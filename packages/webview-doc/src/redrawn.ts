/**
 * What stays as it is when the text is drawn anew while a person writes in it, because the host
 * sent it back or others changed it (KF-D137): the cursor's place, told block by block, the
 * paragraphs that have no words yet, words that are LaTeX only half written, and what is selected.
 */
import { Fragment, Mark, type Node as PMNode } from 'prosemirror-model';
import { type EditorState, NodeSelection, type Selection, TextSelection } from 'prosemirror-state';
import { Transform } from 'prosemirror-transform';
import {
  type Block,
  EditHistory,
  type TextChange,
  applyOps,
  applyTextChanges,
  changesAfter,
  joinInsertions,
  loneDollar,
  partition,
  placeAfter,
  textChanges,
  typedChange,
} from '@palimtex/core/browser';
import { resolveSourceRangeToPmRange } from './popover.js';
import {
  type KeptBlock,
  type ProjectionResult,
  diffProjectedBlocksToSourceOps,
  inlineRuns,
  inlineTokensToPMNodes,
  isBlankParagraph,
  missingBreaks,
  placesOf,
  projectLatexToDoc,
  readAround,
  serializeBlockNode,
} from './projection.js';
import { palimtexSchema } from './schema.js';

/** Stands in the text a page says where a block's words begin and end, to find that; in no paper. */
const HERE = '\ue0ff';
/** Stand for a `$` and a backslash that are text, while the words around them are read; in no paper. */
const [SIGN, BACKSLASH] = ['\ue0fe', '\ue0fd'];
const SIGNS = new RegExp(`[${SIGN}${BACKSLASH}]`, 'g');

/** What stands around the words of a block, for each run of them: an item's command, and spaces. */
const aroundWords = (node: PMNode): string[] =>
  inlineRuns(node).map(({ node: run, at }) => {
    const lead = node.isTextblock ? '' : String(node.resolve(at - 1).node(1).attrs.lead);
    const [, before, after] = /^(\s*)(?:.*?)(\s*)$/s.exec(placesOf(run))!;
    return `${lead}|${before}|${after}`;
  });

/** A block with each run of text and each unit in its words by `change`. */
const withWords = (block: PMNode, change: (words: PMNode) => PMNode): PMNode =>
  block.copy(
    Fragment.fromArray(
      block.children.map((one) => (one.isInline ? change(one) : withWords(one, change))),
    ),
  );

/** A unit written with other LaTeX. */
const unitWith = (unit: PMNode, raw: string): PMNode =>
  unit.type.create({ ...unit.attrs, raw }, null, unit.marks);

/** Where the formulas in the words of a block begin, in its LaTeX. */
function formulasIn(block: PMNode): number[] {
  const marked = withWords(block, (one) =>
    one.type.name === 'inline_math' ? unitWith(one, HERE + String(one.attrs.raw)) : one,
  );
  let at = 0;
  const parts = serializeBlockNode(marked).split(HERE);
  return parts.slice(0, -1).map((latex) => (at += latex.length));
}

/**
 * Whether the words of a block, read from a file, would be shown as they are, each in its place,
 * with every formula there is: a `$` typed before one would begin another that ends in it (KF D144).
 */
function readsAsItself(node: PMNode): boolean {
  if (node.type.name === 'caption_block') {
    // A caption is shown without the spaces at its ends.
    const words = palimtexSchema.nodes.paragraph.create(null, node.content);
    return readsAsItself(words) && placesOf(node).trim() === placesOf(node);
  }
  const { doc } = projectLatexToDoc(serializeBlockNode(node));
  const read = doc.firstChild!;
  if (doc.childCount !== 1 || read.type !== node.type) return false;
  const formulas = formulasIn(read);
  if (!formulasIn(node).every((formula) => formulas.includes(formula))) return false;
  return aroundWords(read).join('\n') === aroundWords(node).join('\n');
}

/** Whether the cursor is right after a command typed by hand: the next letter is one more of its name. */
function isNaming(doc: PMNode, cursor: number): boolean {
  const before = doc.resolve(cursor).nodeBefore;
  return before?.isText === true && /(?<!\\)(?:\\\\)*\\[A-Za-z]+$/.test(before.text!);
}

/** What ends an environment or a formula begun in a paragraph above. */
const ENDS = /\\end\s*\{|\\\]|\$\$/;

/** Whether the file has a paragraph at `at`, and no part of an environment or a formula. */
const hasParagraph = (source: string, at: number): boolean =>
  partition(source).some(({ kind, from, to }) => kind === 'paragraph' && from <= at && at < to);

/** A place once `changes` are made: before, and after, what is put in right there. */
function placesOnceMade(at: number, changes: readonly TextChange[]): number[] {
  const others = changes.filter(({ from, removed }) => from !== at || removed.length > 0);
  return [placeAfter(at, others), placeAfter(at, changes)];
}

/** Line breaks as the file has them: the editor makes its own, whatever the file's are. */
export const asInFile = (source: string, latex: string): string =>
  source.includes('\r\n') ? latex.replace(/\r?\n/g, '\r\n') : latex;

/** The file's text as a page has it: the text it was drawn from, with what was done to it since. */
export function textOfPage(proj: ProjectionResult, doc: PMNode): string {
  const { source } = proj;
  const ops = joinInsertions(diffProjectedBlocksToSourceOps(source, 'main.tex', proj, doc));
  return applyOps(
    source,
    ops.map((op) => ({ ...op, replacement: asInFile(source, op.replacement) })),
  );
}

/**
 * What makes the text `before` into `after`, for undo: `typed` is what was typed, when it was
 * typing, `isAtEnd` whether the cursor was at the end of its paragraph.
 */
export function changesMade(
  before: string,
  after: string,
  typed?: string,
  isAtEnd = false,
): TextChange[] {
  if (typed === undefined) return textChanges(before, after);
  const change = typedChange(before, after, typed);
  // Enter at the end of a paragraph puts lines in right there, and not before the next one, which
  // makes the same text: ⌘Z then puts the cursor back where it was.
  const isLines = change.every(({ removed, inserted }) => /^[\r\n]+$/.test(removed + inserted));
  // A paragraph put in after a card has its line breaks before it for the same reason: ⌘Y puts the
  // cursor after its words, and not in the next one.
  const isParagraph = change.every(
    ({ removed, inserted }) => !removed && /\S[ \t]*[\r\n]+$/.test(inserted),
  );
  return (isAtEnd && isLines) || isParagraph ? textChanges(before, after) : change;
}

const PARAGRAPH_ENDS = /\n[ \t]*\r?\n/;

/**
 * Whether the paragraph at `at` of the text `now` had a `$` too many already in `before`, the text
 * without what was typed here: that is the paper's own, and no dollar sign of the person's.
 */
export function hadLoneDollar(before: string, now: string, at: number): boolean {
  const from = at - now.slice(0, at).split(PARAGRAPH_ENDS).at(-1)!.length;
  const to = at + now.slice(at).split(PARAGRAPH_ENDS)[0]!.length;
  // Where it is in `before`, with the words there that others were typed over.
  let [start, end, grown] = [from, to, 0];
  for (const change of textChanges(before, now)) {
    const [first, more] = [change.from + grown, change.inserted.length - change.removed.length];
    grown += more;
    if (first > to) break;
    end -= more;
    if (first + change.inserted.length < from) start -= more;
    else {
      start = Math.min(start, change.from);
      end = Math.max(end, change.from + change.removed.length);
    }
  }
  const paragraphs = before.slice(start, end).split(PARAGRAPH_ENDS);
  return paragraphs.some((words) => loneDollar(words) !== undefined);
}

/** `before`, the text `now` without what was typed here, once others made `theirs` in `now`. */
export function othersText(before: string, now: string, theirs: readonly TextChange[]): string {
  const back = textChanges(now, before).flatMap((change) => changesAfter([change], theirs) ?? []);
  return applyTextChanges(applyTextChanges(now, theirs), back);
}

/** A block of the page, and where the cursor is, counted from the block's start, when in it. */
interface KeptHere extends KeptBlock {
  cursor?: number | undefined;
}

/** A page a person writes in: what it was drawn from, as it is now, and where the cursor is. */
export interface WrittenPage {
  proj: ProjectionResult;
  doc: PMNode;
  cursor: number;
}

/**
 * The blocks of a page that reading `next` anew would lose. A blank paragraph stays while the file
 * has a line for it, or the cursor is in it (`isCursorStaying`); a block whose words are LaTeX only
 * half written, while the cursor is in it or it would take in the blocks after it; and a paragraph
 * that ends what was begun above it, while the cursor is in it: read, it is a card, which has no
 * place for the cursor, and what is typed next would go into another paragraph (KF D198).
 */
function keptBlocks(
  { proj, doc, cursor }: WrittenPage,
  next: string,
  isCursorStaying: boolean,
): KeptHere[] {
  const asDrawn = new Set(proj.doc.children);
  const found: Array<{
    node: PMNode;
    pos: number;
    cursor?: number | undefined;
    isNamed: boolean;
    isEnd: boolean;
  }> = [];
  doc.forEach((node, pos) => {
    if (inlineRuns(node).length === 0) return;
    const isKept = proj.entryById.get(String(node.attrs.blockId))?.isKept;
    if (asDrawn.has(node) && !isKept) return;
    const here = cursor > pos && cursor < pos + node.nodeSize ? cursor - pos : undefined;
    const isNamed = here !== undefined && isNaming(doc, cursor);
    const isWhole = !isBlankParagraph(node) && !isNamed && readsAsItself(node);
    const isEnd =
      isWhole &&
      here !== undefined &&
      node.type.name === 'paragraph' &&
      ENDS.test(node.textContent);
    if (isWhole && !isEnd) return;
    found.push({ node, pos, cursor: here, isNamed, isEnd });
  });
  if (found.length === 0) return [];

  const marked = new Transform(doc);
  for (const { node, pos } of [...found].reverse()) {
    const [first, last] = [inlineRuns(node)[0]!, inlineRuns(node).at(-1)!];
    marked.insert(pos + last.at + last.node.content.size, palimtexSchema.text(HERE));
    marked.insert(pos + first.at, palimtexSchema.text(HERE));
  }
  const parts = textOfPage(proj, marked.doc).split(HERE);
  if (parts.length !== 2 * found.length + 1) return [];
  const changes = textChanges(parts.join(''), next);
  const kept = new Map<number, KeptHere>();
  let length = 0;
  const marks = parts.slice(1).map((_part, i) => (length += parts[i]!.length));
  const places = found.map(({ node }, i) => {
    const runs = inlineRuns(node);
    const after = serializeBlockNode(node).length - runs.at(-1)!.serTo;
    return { from: marks[2 * i]! - runs[0]!.serFrom, to: marks[2 * i + 1]! + after };
  });
  const written = found.flatMap(({ node, cursor: here, isNamed, isEnd }, i): KeptHere[] => {
    if (isBlankParagraph(node)) return [];
    const at = placesOnceMade(places[i]!.from, changes)[1]!;
    const to = placesOnceMade(places[i]!.to, changes)[0]!;
    const words = asWritten(node, next.slice(at, to), isNamed);
    // Taken back, or made whole by others: it is read as any other block.
    if (!words || (words !== node && !isNamed && readsAsItself(words))) return [];
    if (isEnd && hasParagraph(next, at)) return [];
    return [{ at, to, node: words, cursor: here }];
  });
  for (const block of written)
    if (block.cursor !== undefined || takesInMore(next, written, block)) kept.set(block.at, block);
  const blocks = partition(readAround(next, [...kept.values()]));
  for (const [i, { node, cursor: here }] of found.entries()) {
    if (!isBlankParagraph(node)) continue;
    const between = placesOnceMade(places[i]!.from, changes).filter((at) =>
      missingBreaks(next, blocks, at),
    );
    const at =
      between.find((place) => hasLine(next, blocks, place)) ??
      (here !== undefined && isCursorStaying ? between[0] : undefined);
    if (at === undefined || kept.get(at)?.cursor !== undefined) continue;
    // Its spaces go with the line when others took that out.
    const isThere = next.startsWith(node.textContent, at);
    const blank = isThere ? node : node.type.create(node.attrs);
    kept.set(at, { at, to: at + blank.textContent.length, node: blank, cursor: here });
  }
  return [...kept.values()].sort((a, b) => a.at - b.at);
}

/**
 * `node` with `latex` for its own: with what was a unit still one, and what was typed of another as
 * the text it was, or all of it as text. `isNamed`: the last letter typed is of a command's name,
 * which goes on. Undefined when it cannot be.
 */
function asWritten(node: PMNode, latex: string, isNamed: boolean): PMNode | undefined {
  const inOneLine = (text: string) => text.replace(/\r\n|\n|\r/g, ' ');
  const isIt = (made: PMNode) => inOneLine(serializeBlockNode(made)) === inOneLine(latex);
  if (isIt(node)) return node;
  const [run] = inlineRuns(node);
  if (!latex || !run || node.type.name.endsWith('_list')) return undefined;
  const after = serializeBlockNode(node).length - run.serTo;
  const words = inOneLine(latex.slice(run.serFrom, latex.length - after));
  // A `$` that is text on the page begins no formula, and such a command no unit: a letter stands
  // in the place of the sign while they are read.
  const asLetters = (text: string) =>
    text.replace(/\\[\s\S]|\$/g, (one) => {
      if (one === '$') return SIGN;
      return isNamed && /[A-Za-z]/.test(one) ? BACKSLASH + one[1] : one;
    });
  const asSigns = (text: string) => text.replaceAll(SIGN, '$').replaceAll(BACKSLASH, '\\');
  const asText = (text: PMNode, words: string) => palimtexSchema.text(words, text.marks);
  const typed = withWords(node, (one) => (one.isText ? asText(one, asLetters(one.text!)) : one));
  const changes = textChanges(serializeBlockNode(node), inOneLine(latex));
  let masked = words;
  for (const { index, 0: letter } of serializeBlockNode(typed).matchAll(SIGNS)) {
    const at = placeAfter(index, changes) - run.serFrom;
    if (masked[at] === asSigns(letter))
      masked = masked.slice(0, at) + letter + masked.slice(at + 1);
  }
  const { nodes, hasComment } = inlineTokensToPMNodes(masked, 0, [], []);
  const read = withWords(node.type.create(node.attrs, nodes), (one) =>
    one.isText ? asText(one, asSigns(one.text!)) : unitWith(one, asSigns(String(one.attrs.raw))),
  );
  if (!hasComment && isIt(read)) return read;
  const made = node.type.create(node.attrs, words ? palimtexSchema.text(words) : undefined);
  return isIt(made) ? made : undefined;
}

/** Whether one of the blocks half written makes other blocks of what follows it. */
function takesInMore(source: string, written: readonly KeptBlock[], one: KeptBlock): boolean {
  const others = written.filter((block) => block !== one);
  const [without, withIt] = [written, others].map((kept) => partition(readAround(source, kept)));
  return without!.length !== withIt!.length || without!.some(({ to }, i) => to !== withIt![i]!.to);
}

/** Whether words put in at `at` would be a paragraph of their own as the file is. */
function hasLine(source: string, blocks: readonly Block[], at: number): boolean {
  const missing = missingBreaks(source, blocks, at);
  return missing !== undefined && !missing.before && !missing.after;
}

/**
 * `kept`, when a change is taken or brought back and the cursor goes to its end, `cursor`: with a
 * blank paragraph where that, or lines it put in, leaves a line for one.
 */
function withBlanks(
  kept: readonly KeptHere[],
  changes: readonly TextChange[],
  cursor: number,
  source: string,
): KeptHere[] {
  const blocks = partition(readAround(source, kept));
  const lines = changes.filter(({ inserted }) => /^[\r\n]+$/.test(inserted));
  const places = [cursor, ...lines.map(({ from }) => from)].filter(
    (at) => hasLine(source, blocks, at) && !kept.some((block) => block.at === at),
  );
  const node = palimtexSchema.nodes.paragraph.create();
  return [...kept, ...[...new Set(places)].map((at) => ({ at, to: at, node }))]
    .map((block) => ({ ...block, cursor: block.at === cursor ? 1 : undefined }))
    .sort((a, b) => a.at - b.at);
}

/** Where a page drawn with `kept` has the blank paragraph of it that the cursor is in. */
function cursorInBlank(
  { doc, entryById }: ProjectionResult,
  kept: readonly KeptHere[],
): number | undefined {
  const here = kept.find(({ node, cursor }) => cursor !== undefined && isBlankParagraph(node));
  let place: number | undefined;
  doc.forEach((node, pos) => {
    const entry = entryById.get(String(node.attrs.blockId));
    if (here && entry?.block.kind === 'blank' && entry.contentFrom === here.at)
      place = pos + Math.min(here.cursor!, node.nodeSize - 1);
  });
  return place;
}

/**
 * Where the last of `changes` ends in the text they make: the cursor is put there. Letters typed at
 * the end of a line can take the place of the space there and give the line its break again: the
 * cursor is after the letters, not on the next line.
 */
export function endOfChanges(changes: readonly TextChange[]): number {
  let [end, grown] = [0, 0];
  for (const { from, removed, inserted } of changes) {
    const lineEnd = /^[ \t]+$/.test(removed) ? /(?<=\S)\r?\n$/.exec(inserted)?.[0] : undefined;
    end = from + grown + inserted.length - (lineEnd?.length ?? 0);
    grown += inserted.length - removed.length;
  }
  return end;
}

/** A change taken or brought back: what it made of the text, and the cursor's place in that. */
export interface CursorMoved {
  changes: readonly TextChange[];
  to: number;
}

/**
 * The page anew, as the file is now, with what a person is writing on it kept. `cursor` is where
 * the cursor is on it, when it was `moved` or is in a blank paragraph.
 */
export function drawnAnew(
  page: WrittenPage,
  source: string,
  moved?: CursorMoved,
): { proj: ProjectionResult; cursor?: number } {
  let kept = keptBlocks(page, source, !moved);
  if (moved) kept = withBlanks(kept, moved.changes, moved.to, source);
  const proj = projectLatexToDoc(source, kept);
  const cursor = cursorInBlank(proj, kept) ?? (moved && placeOf(proj, moved.to));
  return cursor === undefined ? { proj } : { proj, cursor };
}

/** Where a place in the file is on the page; after a space the page leaves out, at its word. */
function placeOf(proj: ProjectionResult, at: number): number | undefined {
  const [here, atWord] = [at, proj.source.slice(0, at).replace(/[ \t]+$/, '').length].map(
    (place) => resolveSourceRangeToPmRange(proj, place, place)?.from,
  );
  if (here === undefined || atWord === undefined) return here;
  return proj.doc.resolve(here).sameParent(proj.doc.resolve(atWord)) ? here : atWord;
}

/** What a block shows. */
const shownIn = (node: PMNode): string =>
  node.isLeaf ? String(node.attrs.rawLatex ?? '') : placesOf(node);

/** More than this many pairs of blocks are not compared one by one. */
const MOST_PAIRS = 1_000_000;

/** For each of `before`, the same one in `after`: the most of them that are in one order in both. */
function samePairs(before: readonly string[], after: readonly string[]): Array<number | undefined> {
  const same: Array<number | undefined> = before.map(() => undefined);
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  for (; start < shorter && before[start] === after[start]; start++) same[start] = start;
  let end = 1;
  for (; end <= shorter - start && before.at(-end) === after.at(-end); end++)
    same[before.length - end] = after.length - end;
  const rows = before.length - end + 1 - start;
  const columns = after.length - end + 1 - start;
  if (rows * columns > MOST_PAIRS) return same;
  const isSame = (i: number, j: number) => before[start + i] === after[start + j];
  // How many from i and from j on can be the same.
  const most = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1));
  for (let i = rows - 1; i >= 0; i--)
    for (let j = columns - 1; j >= 0; j--)
      most[i]![j] = isSame(i, j)
        ? most[i + 1]![j + 1]! + 1
        : Math.max(most[i + 1]![j]!, most[i]![j + 1]!);
  for (let i = 0, j = 0; i < rows && j < columns;) {
    if (isSame(i, j)) {
      same[start + i] = start + j;
      i += 1;
      j += 1;
    } else if (most[i + 1]![j]! >= most[i]![j + 1]!) i += 1;
    else j += 1;
  }
  return same;
}

/**
 * Which block of the page `next` a block of the page `shown` is: the same one, else of those
 * between its neighbours the one that has the most of it. Undefined when none has any.
 */
export function blocksAfter(shown: PMNode, next: PMNode): (index: number) => number | undefined {
  const before = shown.children.map(shownIn);
  const after = next.children.map(shownIn);
  const same = samePairs(before, after);
  return (index) => {
    if (same[index] !== undefined) return same[index];
    const from =
      (same
        .slice(0, index)
        .filter((at) => at !== undefined)
        .at(-1) ?? -1) + 1;
    const to = same.slice(index).find((at) => at !== undefined) ?? after.length;
    let best: number | undefined;
    let most = 0;
    for (let at = from; at < to; at++) {
      if (shown.child(index).type !== next.child(at).type) continue;
      const changes = textChanges(before[index]!, after[at]!);
      const kept = changes.reduce(
        (left, { removed }) => left - removed.length,
        before[index]!.length,
      );
      if (kept > most) [best, most] = [at, kept];
    }
    return best;
  };
}

const startOf = (doc: PMNode, index: number): number =>
  doc.children.slice(0, index).reduce((at, node) => at + node.nodeSize, 0);

/** Where places of the page `shown` are on the page `next`: in the same block, by its words. */
function placesAfter(shown: PMNode, next: PMNode): (at: number) => number {
  const blockOf = blocksAfter(shown, next);
  return (at) => {
    const index = shown.resolve(at).index(0);
    const there = index < shown.childCount ? blockOf(index) : undefined;
    if (there === undefined) return placeAfter(at, textChanges(placesOf(shown), placesOf(next)));
    const [block, now] = [shown.child(index), next.child(there)];
    const offset = at - startOf(shown, index);
    if (block.isLeaf || offset === 0) return startOf(next, there) + offset;
    // One paragraph with the one above it now that what was between them is gone (KF D169).
    const words = placesOf(block);
    const isJoined = words !== '' && index > 0 && blockOf(index - 1) === there;
    const joinedAt = isJoined ? placesOf(now).lastIndexOf(words) : -1;
    if (joinedAt > 0) return startOf(next, there) + joinedAt + offset;
    const changes = textChanges(placesOf(block), placesOf(now));
    // After what it was after: what others put in right there comes behind it.
    return startOf(next, there) + 1 + placesOnceMade(offset - 1, changes)[0]!;
  };
}

/** Whether two nodes are one unit (a formula, a citation, an equation's card) written the same. */
const isSameUnit = (a: PMNode, b: PMNode): boolean =>
  a.type === b.type && a.attrs.raw === b.attrs.raw && shownIn(a) === shownIn(b);

/**
 * Where the unit chosen at `at` is on the page `next`; undefined when it is gone, or cannot be told
 * for certain from another one written the same: nothing is chosen in its place.
 */
function unitAfter(shown: PMNode, next: PMNode, at: number): number | undefined {
  const unit = shown.nodeAt(at)!;
  const isThere = (pos: number) => {
    const there = pos < 0 ? null : next.nodeAt(pos);
    return there !== null && isSameUnit(there, unit);
  };
  // In its block as it was, wherever that is now: among blocks that say the same, by their order.
  const index = shown.resolve(at).index(0);
  const written = (node: PMNode) => `${node.type.name} ${serializeBlockNode(node)}`;
  const block = written(shown.child(index));
  const [before, after] = [shown, next].map((doc) =>
    doc.children.flatMap((node, i) => (written(node) === block ? [i] : [])),
  );
  if (before!.length === after!.length) {
    const there = startOf(next, after![before!.indexOf(index)]!) + at - startOf(shown, index);
    return isThere(there) ? there : undefined;
  }
  // Its block says something else now: the unit is known by its words, when it is the only one.
  const isOnly = [shown, next].every((doc) => {
    let count = 0;
    doc.descendants((node) => {
      if (isSameUnit(node, unit)) count += 1;
    });
    return count === 1;
  });
  const placeOf = placesAfter(shown, next);
  // By where it ends: others can have put words in right before it.
  const there = placeOf(at + unit.nodeSize) - unit.nodeSize;
  return isOnly && isThere(there) ? there : undefined;
}

const formatsOf = (marks: readonly Mark[]): readonly Mark[] =>
  marks.filter(({ type }) => ['bold', 'italic', 'underline'].includes(type.name));

/** Formats a person switched on or off for what they type next; others are left by what they deleted. */
const chosenFormats = new WeakSet<readonly Mark[]>();
export const chooseFormats = (formats: readonly Mark[]): readonly Mark[] => {
  chosenFormats.add(formats);
  return formats;
};
export const formatsChosen = ({ storedMarks }: EditorState): readonly Mark[] | null =>
  storedMarks && chosenFormats.has(storedMarks) ? storedMarks : null;

/**
 * The formats of what is typed next, where the page is drawn anew around the cursor: those switched
 * on or off there (KF D170), and none more where LaTeX written by hand has become formatted words
 * right before it, `\\textbf{red}`. Undefined: those of the words there.
 */
export function formatsAfter(shown: EditorState, now: EditorState): readonly Mark[] | undefined {
  const { selection } = shown;
  if (!selection.empty || !now.selection.empty) return undefined;
  const chosen = formatsChosen(shown);
  if (chosen) return chosen;
  const { nodeBefore } = selection.$from;
  if (!nodeBefore?.isText || !nodeBefore.text!.endsWith('}')) return undefined;
  const [here, there] = [selection.$from, now.selection.$from].map(($at) => formatsOf($at.marks()));
  const isAtEnd = Mark.sameSet(here!, formatsOf(now.selection.$from.nodeAfter?.marks ?? []));
  return isAtEnd && !Mark.sameSet(here!, there!) ? chooseFormats(here!) : undefined;
}

/** What is between two places selected: one unit or card is chosen, and not selected as words. */
export function selectionOver(doc: PMNode, from: number, to: number): Selection {
  const node = doc.nodeAt(from);
  const isUnit = node?.isAtom && !node.isText && from + node.nodeSize === to;
  return isUnit && NodeSelection.isSelectable(node)
    ? NodeSelection.create(doc, from)
    : TextSelection.create(doc, from, to);
}

/**
 * What is selected on the page `next`, drawn in place of the one shown: the same words, or the
 * cursor at `cursor`. A unit that is chosen, as Backspace beside a formula does, is chosen there
 * too, and not selected as words, which Enter would put the new line in place of (KF D145).
 * Undefined when the page has no text for the cursor.
 */
export function selectionAfter(
  { doc: shown, selection }: Pick<EditorState, 'doc' | 'selection'>,
  next: PMNode,
  cursor?: number,
): Selection | undefined {
  const placeOf = cursor === undefined ? placesAfter(shown, next) : () => cursor;
  const place = (at: number) => Math.max(0, Math.min(placeOf(at), next.content.size));
  const [anchor, head] = [place(selection.anchor), place(selection.head)];
  const isUnit = selection instanceof NodeSelection;
  const unit = isUnit && cursor === undefined ? unitAfter(shown, next, selection.from) : undefined;
  if (unit !== undefined) return NodeSelection.create(next, unit);
  // Nothing else is selected for a unit that is gone.
  const now = TextSelection.between(next.resolve(isUnit ? head : anchor), next.resolve(head));
  return now instanceof TextSelection ? now : undefined;
}

/** A range of text edited or inserted in a source file. */
export interface SourceEditSpan {
  from: number;
  to: number;
  inserted: string;
}

/** Where a source range sits in `proj`: block index range, or a pure boundary insertion offset. */
function touchedBlockRange(
  proj: ProjectionResult,
  { from, to, inserted }: SourceEditSpan,
): { blocks: [number, number] | null; boundary?: number } {
  const { entries } = proj;
  if (entries.length === 0) return { blocks: [0, 0] };
  const blockAt = (place: number): number => {
    let [low, high] = [0, entries.length];
    while (low < high) {
      const mid = (low + high) >> 1;
      if (entries[mid]!.contentFrom <= place) low = mid + 1;
      else high = mid;
    }
    return Math.max(0, low - 1);
  };
  if (from === to && inserted !== '') {
    const idx = blockAt(from);
    const entry = entries[idx];
    const next = entries[idx + 1];
    const atStart = entry && (from === entry.contentFrom || from === entry.block.from);
    const atEnd = entry && (from === entry.contentTo || from === entry.block.to);
    const inGap = entry && next && from > entry.contentTo && from < next.contentFrom;
    if (
      inGap ||
      (atStart && /\n[ \t]*\r?\n$/.test(inserted)) ||
      (atEnd && /^\r?\n[ \t]*\r?\n/.test(inserted))
    ) {
      return { blocks: null, boundary: from };
    }
  }
  const firstIdx = blockAt(from);
  const first = entries[firstIdx]?.command ? firstIdx - 1 : firstIdx;
  if (from === to) return { blocks: [first, firstIdx] };
  const endPos = Math.max(from, to - 1);
  let lastIdx = blockAt(endPos);
  if (
    entries[lastIdx + 1] &&
    to === entries[lastIdx + 1]!.contentFrom &&
    from >= entries[lastIdx]!.contentTo
  ) {
    lastIdx += 1;
  }
  return { blocks: [first, lastIdx] };
}

function boundaryTouchedBy(
  proj: ProjectionResult,
  boundary: number,
  edit: SourceEditSpan,
): boolean {
  if (edit.from < boundary && edit.to > boundary) return true;
  if (edit.from === boundary && edit.to > boundary) return true;
  if (edit.to === boundary && edit.from < edit.to && edit.inserted === '') {
    const idx = proj.entries.findIndex(
      (e) => e.contentFrom <= edit.from && edit.from <= e.block.to,
    );
    const entry = idx >= 0 ? proj.entries[idx] : undefined;
    if (entry && edit.from <= entry.contentFrom) return true;
  }
  return false;
}

/** Whether two edits on `proj` touch the same paragraph/block (Proposal C, KF-D192). */
export function editsCollide(
  proj: ProjectionResult,
  a: SourceEditSpan,
  b: SourceEditSpan,
): boolean {
  const ra = touchedBlockRange(proj, a);
  const rb = touchedBlockRange(proj, b);
  if (ra.blocks && rb.blocks) return ra.blocks[0] <= rb.blocks[1] && rb.blocks[0] <= ra.blocks[1];
  if (ra.boundary !== undefined && rb.boundary !== undefined) return ra.boundary === rb.boundary;
  if (ra.boundary !== undefined) return boundaryTouchedBy(proj, ra.boundary, b);
  return boundaryTouchedBy(proj, rb.boundary!, a);
}

/** Summarize dropped typing for the conflict banner so nothing typed is silently lost. */
export function formatDroppedTyping(
  edits: readonly { removed: string; inserted: string }[],
): string {
  const insertedRaw = edits.map((e) => e.inserted).filter((s) => s.length > 0);
  const inserted = insertedRaw.join(' ').trim();
  if (inserted) return inserted.length > 300 ? `${inserted.slice(0, 300)}…` : inserted;
  if (insertedRaw.some((s) => /\n/.test(s))) return 'a paragraph break';
  const removedRaw = edits.map((e) => e.removed).filter((s) => s.length > 0);
  const removed = removedRaw.join(' ').trim();
  if (removed) {
    const short = removed.length > 200 ? `${removed.slice(0, 200)}…` : removed;
    return `deleted “${short}”`;
  }
  if (removedRaw.some((s) => /\n/.test(s))) return 'a deleted paragraph break';
  return '';
}

/** Calm conflict banner copy matching D173 style when colliding unsent/unstored edits are dropped. */
export function collisionBannerMessage(mode: 'editing' | 'suggesting', dropped: string): string {
  const done = mode === 'editing' ? 'written' : 'suggested';
  return `Another change arrived in this paragraph, so your unsent edits were not ${done}.${
    dropped ? ` You had written: ${dropped}` : ''
  }`;
}

/** `typed` in the text the person's own accept made; what it replaced is typed right after it. */
function typedBeside(typed: readonly TextChange[], theirs: readonly TextChange[]): TextChange[] {
  return typed.flatMap((change) => {
    const [after] = changesAfter([change], theirs) ?? [];
    if (after) return [after];
    const from = placeAfter(change.from + change.removed.length, theirs);
    return change.inserted ? [{ from, removed: '', inserted: change.inserted }] : [];
  });
}

/**
 * Resolve an incoming `document.load` in Editing mode under Proposal C (KF-D192):
 * - Resets `EditHistory` whenever an outside change arrives (`theirs.length > 0`).
 * - Keeps unsent typing in untouched paragraphs, drops colliding unsent typing (and detects
 *   in-flight edits refused due to an outside change in the same paragraph), and returns the
 *   dropped words for the conflict banner.
 * What the person changed themselves beside the view (`isOwn`: an accept, words typed in Source) is
 * no outside change: ⌘Z goes back past it, and all unsent typing is kept (KF-D195).
 */
export function resolveEditingOutsideChange(params: {
  currentSource: string;
  sentText: string | null;
  nextSource: string;
  typed: readonly TextChange[];
  editHistory: EditHistory;
  textOfOthers: string;
  isOwn?: boolean;
}): {
  theirs: TextChange[];
  keptTyped: TextChange[];
  hasCollision: boolean;
  droppedWords: string | null;
  nextEditHistory: EditHistory;
  nextTextOfOthers: string;
} {
  const { currentSource, sentText, nextSource, typed, editHistory, textOfOthers } = params;
  const base = sentText ?? currentSource;
  const theirs = textChanges(base, nextSource);
  if (theirs.length === 0) {
    return {
      theirs,
      keptTyped: [...typed],
      hasCollision: false,
      droppedWords: null,
      nextEditHistory: editHistory,
      nextTextOfOthers: textOfOthers,
    };
  }

  const nextTextOfOthers = othersText(textOfOthers, base, theirs);
  if (params.isOwn) {
    return {
      theirs,
      keptTyped: typedBeside(typed, theirs),
      hasCollision: false,
      droppedWords: null,
      nextEditHistory: editHistory.follow(theirs),
      nextTextOfOthers,
    };
  }
  const nextEditHistory = new EditHistory();
  const baseProj = projectLatexToDoc(base);
  const theirSpans: SourceEditSpan[] = theirs.map((t) => ({
    from: t.from,
    to: t.from + t.removed.length,
    inserted: t.inserted,
  }));

  const keptRaw: TextChange[] = [];
  const droppedTyped: TextChange[] = [];
  for (const ch of typed) {
    const span: SourceEditSpan = {
      from: ch.from,
      to: ch.from + ch.removed.length,
      inserted: ch.inserted,
    };
    if (theirSpans.some((t) => editsCollide(baseProj, span, t))) droppedTyped.push(ch);
    else keptRaw.push(ch);
  }

  const keptTyped: TextChange[] = [];
  if (keptRaw.length > 0) {
    const rebased = changesAfter(keptRaw, theirs);
    if (rebased) keptTyped.push(...rebased);
    else droppedTyped.push(...keptRaw);
  }

  const droppedInFlight: TextChange[] = [];
  if (sentText !== null && nextSource !== currentSource) {
    const sentEdits = textChanges(currentSource, sentText);
    const external = textChanges(currentSource, nextSource);
    const currProj = projectLatexToDoc(currentSource);
    const externalSpans: SourceEditSpan[] = external.map((t) => ({
      from: t.from,
      to: t.from + t.removed.length,
      inserted: t.inserted,
    }));
    let shift = 0;
    for (const e of sentEdits) {
      const startInSent = e.from + shift;
      const endInSent = startInSent + e.inserted.length;
      shift += e.inserted.length - e.removed.length;
      const eSpan: SourceEditSpan = {
        from: e.from,
        to: e.from + e.removed.length,
        inserted: e.inserted,
      };
      if (!externalSpans.some((ext) => editsCollide(currProj, eSpan, ext))) continue;
      const reverted = theirs.some((t) => {
        const tEnd = t.from + t.removed.length;
        if (e.inserted.length > 0) return t.from < endInSent && startInSent < tEnd;
        return t.from <= startInSent && startInSent <= tEnd && t.inserted.includes(e.removed);
      });
      if (reverted) droppedInFlight.push(e);
    }
  }

  const allDropped = [...droppedTyped, ...droppedInFlight];
  const hasCollision = allDropped.length > 0;
  return {
    theirs,
    keptTyped,
    hasCollision,
    droppedWords: hasCollision ? formatDroppedTyping(allDropped) : null,
    nextEditHistory,
    nextTextOfOthers,
  };
}
