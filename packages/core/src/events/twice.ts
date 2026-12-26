import type { HistoryFile, PalimtexEvent } from './index.js';
import { formatId, idKindOf, idNamePartOf, idNumberOf, renameIds } from './ids.js';
import { MAKES, madeBy } from './order.js';
import { lastRead } from './seen.js';

/**
 * Two things with one number, told apart. Versions before 0.2 gave a number twice when a clock was
 * behind, on two git branches that were joined later, when two computers wrote one person's file,
 * and when an inner PalimTeX folder was taken in. Nothing is written for it: it is worked out each
 * time the history is read, from the entries alone, so every computer gets the same.
 *
 * - The thing made first, by its entry's time (then the lower hash), keeps the number.
 * - Each other is read under a number with a code from its entry's hash (`C-9c1e-003`), and so is
 *   its place in the text.
 * - An entry of an old file means the nearest one before it along its own chain, else (it is in
 *   another person's file) the last one made before it, by their times. One with a step means the
 *   one that kept the number among those its writer had read. Otherwise the one that kept it.
 * - 0.1 added the entries of an inner folder after the latest one of each person, whatever their
 *   times: those follow an entry of the project around it, and mean things that were added so too.
 */

/** A thing whose number another one has too. */
interface Thing {
  /** Its first entry: a PDF's number is reserved, then the PDF is published. */
  entry: PalimtexEvent;
  isPublished: boolean;
  /** The number it is read under. */
  id: string;
}

export interface ToldApart {
  /** The entries of each line, the numbers in them as they are read. An unchanged one is itself. */
  lines: PalimtexEvent[][];
  /**
   * Of each number that two things had: a number that means only the one that kept it. An entry of
   * an old file has to use it, as the number alone would mean the nearest one before it.
   */
  exact: ReadonlyMap<string, string>;
}

const PUBLISHED = 'pdf.build_published';

const NO_NUMBERS: readonly string[] = [];

/** The numbers an entry gives: its thing's, and that of a comment's place in the text. */
export function given(event: PalimtexEvent): readonly string[] {
  if (!MAKES[event.type]) return NO_NUMBERS;
  const id = madeBy(event);
  const { comment } = event.payload as { comment?: { anchor?: { anchorId?: unknown } } };
  const anchorId = event.type === 'comment.created' ? comment?.anchor?.anchorId : undefined;
  if (typeof anchorId !== 'string') return id === undefined ? NO_NUMBERS : [id];
  return id === undefined ? [anchorId] : [id, anchorId];
}

/** What an entry is about, where it can be seen without going through all of it. */
const ABOUT = ['commentId', 'revisionId', 'requestId', 'checkpointId', 'sessionId', 'buildId'];

/** A number with a code, as a thing that did not keep its own is read (`C-9c1e-003`). */
const isCoded = (id: string): boolean => /^[0-9a-f]{4,}$/.test(idNamePartOf(id) ?? '');

/** The length of a code, unless that one is in use. */
const CODE = 4;

/**
 * `lines`: every entry once, those of each file in its order. `files`: the files as they are, for
 * what a writer had read of each.
 */
export function tellApart(
  lines: readonly PalimtexEvent[][],
  files: readonly HistoryFile[],
): ToldApart {
  const makers = new Map<string, PalimtexEvent[]>();
  for (const line of lines) {
    for (const event of line) {
      for (const id of given(event)) {
        const others = makers.get(id);
        if (others) others.push(event);
        else makers.set(id, [event]);
      }
    }
  }
  const twice = new Set<string>();
  for (const [id, entries] of makers) if (areSeveral(entries) && idKindOf(id)) twice.add(id);
  const namesOne = ({ payload }: PalimtexEvent) => {
    for (const key of ABOUT) {
      const id = payload[key];
      if (typeof id === 'string' && !makers.has(id) && isCoded(id)) return true;
    }
    return false;
  };
  if (twice.size === 0 && !lines.some((line) => line.some(namesOne))) {
    return { lines: lines.map((line) => [...line]), exact: new Map() };
  }
  return new Twice(lines, files, makers, twice).toldApart();
}

/** Whether more than one thing was made; a PDF's reservation and its publication are one. */
function areSeveral(entries: readonly PalimtexEvent[]): boolean {
  if (entries.length < 2) return false;
  const published = entries.filter(({ type }) => type === PUBLISHED).length;
  return !(entries.length === 2 && published === 1);
}

type Nearest = ReadonlyMap<string, Thing>;
const NONE: Nearest = new Map();

class Twice {
  private readonly byHash = new Map<string, PalimtexEvent>();
  /** After each entry: the nearest thing of each number along its chain. */
  private readonly nearest = new Map<string, Nearest>();
  /** The things of each number, the one that kept it first. */
  private readonly things = new Map<string, Thing[]>();
  /** The things that have a number with a code, by it. */
  private readonly coded = new Map<string, Thing>();
  /** What a writer had read of the other files, by its entry. */
  private readonly read = new Map<string, Readonly<Record<string, string>>>();
  private readonly exact = new Map<string, string>();
  private places: Map<string, Array<readonly [HistoryFile, number]>> | undefined;
  /** Things by their number without a name part, for a code that is longer or shorter elsewhere. */
  private byNumber: Map<string, PalimtexEvent[]> | undefined;

  constructor(
    private readonly lines: readonly PalimtexEvent[][],
    private readonly files: readonly HistoryFile[],
    private readonly makers: ReadonlyMap<string, readonly PalimtexEvent[]>,
    private readonly twice: ReadonlySet<string>,
  ) {
    // Each after the one it follows.
    const inTurn = lines.flat().sort((a, b) => a.seq - b.seq);
    for (const event of inTurn) this.byHash.set(event.hash, event);
    const alone: Thing[] = [];
    for (const event of inTurn) this.follow(event, alone);
    this.publishReserved(alone);
    this.nameThem();
  }

  private follow(event: PalimtexEvent, alone: Thing[]): void {
    const before = this.nearest.get(event.prevHash) ?? NONE;
    const ids = given(event).filter((id) => this.twice.has(id));
    let after: Map<string, Thing> | undefined;
    for (const id of ids) {
      const isPublished = event.type === PUBLISHED;
      let thing = isPublished ? before.get(id) : undefined;
      if (thing) thing.isPublished = true;
      else {
        thing = { entry: event, isPublished, id };
        this.things.set(id, [...(this.things.get(id) ?? []), thing]);
        if (isPublished) alone.push(thing);
      }
      (after ??= new Map(before)).set(id, thing);
    }
    this.nearest.set(event.hash, after ?? before);
    if (event.step !== undefined) {
      const earlier = this.read.get(event.prevHash);
      this.read.set(event.hash, event.seen ? { ...earlier, ...event.seen } : (earlier ?? {}));
    }
  }

  /** A PDF published in another file than its number was reserved in is that reserved one. */
  private publishReserved(alone: readonly Thing[]): void {
    for (const published of alone) {
      const things = this.things.get(published.id)!;
      const reserved = inOrderMade(things).find((thing) => !thing.isPublished);
      if (!reserved) continue;
      reserved.isPublished = true;
      this.things.set(
        published.id,
        things.filter((thing) => thing !== published),
      );
      published.entry = reserved.entry;
    }
  }

  /** The first keeps the number; each code is as long as it takes to be its own. */
  private nameThem(): void {
    const parts = new Set(this.files.map(({ name }) => /\bw-([a-z0-9]+)\.jsonl$/.exec(name)?.[1]));
    for (const id of this.makers.keys()) parts.add(idNamePartOf(id));
    const isInUse = (code: string, id: string) =>
      parts.has(code) || this.makers.has(id) || this.coded.has(id);
    for (const id of [...this.things.keys()].sort()) {
      const things = inOrderMade(this.things.get(id)!);
      this.things.set(id, things);
      if (things.length < 2) continue;
      for (const [index, thing] of things.entries()) {
        const coded = codedNumber(id, thing.entry, isInUse);
        this.coded.set(coded, thing);
        if (index === 0) this.exact.set(id, coded);
        else thing.id = coded;
      }
    }
  }

  toldApart(): ToldApart {
    const lines = this.lines.map((line) =>
      line.map((event) => {
        const payload = renameIds(event.payload, (id) => this.meantBy(event, id));
        return payload === event.payload ? event : { ...event, payload };
      }),
    );
    return { lines, exact: this.exact };
  }

  /** The number of what an entry means by `id`. */
  private meantBy(event: PalimtexEvent, id: string): string {
    const things = this.things.get(id);
    if (!things) return this.makers.has(id) ? id : (this.byCode(id) ?? id);
    // Also what the entry itself makes.
    const near = this.nearest.get(event.hash)?.get(id);
    if (given(event).includes(id)) return this.numberOf(near!, id);
    if (event.step !== undefined) {
      const known = things.find((thing) => this.hadRead(event, thing.entry));
      if (known) return known.id;
    }
    const isAdded = this.isAddedLater(event);
    const alike = things.filter(({ entry }) => this.isAddedLater(entry) === isAdded);
    const from = alike.length > 0 ? alike : things;
    if (near && from.some(({ entry }) => entry === near.entry)) return this.numberOf(near, id);
    const before = from.filter(({ entry }) => entry.at <= event.at);
    return (before.at(-1) ?? from[0]!).id;
  }

  /**
   * Whether an entry is dated before the one it follows, as those of an inner folder are. 0.1 added
   * them to each person's file; in the shared one the chain alone says what is meant.
   */
  private isAddedLater({ streamId, prevHash, at }: PalimtexEvent): boolean {
    return streamId !== undefined && (this.byHash.get(prevHash)?.at ?? '') > at;
  }

  /** A publication that turned out to be of a reserved number is read as that one. */
  private numberOf(thing: Thing, id: string): string {
    return this.things.get(id)!.find(({ entry }) => entry === thing.entry)!.id;
  }

  /** The thing whose number and code `id` has: `C-9c1e-003`, also where it is `C003` by now. */
  private byCode(id: string): string | undefined {
    const thing = this.coded.get(id);
    if (thing) return thing.id;
    const code = idNamePartOf(id);
    const kind = idKindOf(id);
    if (!code || !isCoded(id)) return undefined;
    const key = (each: string) => `${idKindOf(each)} ${idNumberOf(each)}`;
    if (!this.byNumber) {
      this.byNumber = new Map();
      for (const [each, entries] of this.makers) {
        const same = this.byNumber.get(key(each));
        if (same) same.push(...entries);
        else this.byNumber.set(key(each), [...entries]);
      }
    }
    const made = this.byNumber.get(key(id))?.find(({ hash }) => hash.startsWith(code));
    const its = made && given(made).find((each) => idKindOf(each) === kind);
    return its && (this.things.has(its) ? this.meantBy(made!, its) : its);
  }

  /** Whether the writer of a numbered entry had read another one, when it wrote it. */
  private hadRead(event: PalimtexEvent, other: PalimtexEvent): boolean {
    if (other.streamId === event.streamId) return this.isBefore(other, event);
    const read = this.read.get(event.hash) ?? {};
    return this.placesOf(other).some(([{ name, entries }, at]) => {
      const last = read[name] && lastRead(read[name], entries);
      if (!last) return false;
      // With more before it than there were, the lines of another git branch are among them.
      return last.isAsItWas ? at <= last.at : this.isBefore(other, entries[last.at]!);
    });
  }

  /** The files a thing's first entry is in, and where. */
  private placesOf({ hash }: PalimtexEvent): Array<readonly [HistoryFile, number]> {
    if (!this.places) {
      this.places = new Map(
        [...this.things.values()].flat().map(({ entry }) => [entry.hash, []] as const),
      );
      for (const file of this.files) {
        for (const [at, entry] of file.entries.entries()) {
          this.places.get(entry.hash)?.push([file, at]);
        }
      }
    }
    return this.places.get(hash) ?? [];
  }

  private isBefore(earlier: PalimtexEvent, later: PalimtexEvent): boolean {
    let at: PalimtexEvent | undefined = later;
    while (at && at !== earlier && at.hash !== earlier.hash && at.seq > earlier.seq) {
      at = this.byHash.get(at.prevHash);
    }
    return at?.hash === earlier.hash;
  }
}

const inOrderMade = (things: readonly Thing[]): Thing[] =>
  [...things].sort((a, b) =>
    a.entry.at === b.entry.at
      ? a.entry.hash < b.entry.hash
        ? -1
        : 1
      : a.entry.at < b.entry.at
        ? -1
        : 1,
  );

function codedNumber(
  id: string,
  { hash }: PalimtexEvent,
  isInUse: (code: string, id: string) => boolean,
): string {
  for (let length = CODE; ; length += 1) {
    const code = hash.slice(0, length);
    const coded = formatId(idKindOf(id)!, idNumberOf(id), code);
    if (length >= hash.length || !isInUse(code, coded)) return coded;
  }
}
