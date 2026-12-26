/**
 * Whose the words of each change drawn in the text are (KF D132): the marks of a change have a
 * person's or an agent's colours, part by part, and words one put in and another took out again are
 * shown struck where they were. Worked out from the stored suggestions and the text as it is, so
 * that what is typed in an agent's change has the person's colour at once.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { Decoration } from 'prosemirror-view';
import { type Writer, type WrittenEdit, type WrittenWords, isAllBy } from '@palimtex/core/browser';
import type { ExtractedTrackedRun } from './track-changes.js';

/** A run of changed words in the text, with whose each part of its edits is. */
export interface WrittenRun {
  run: ExtractedTrackedRun;
  edits: readonly WrittenEdit[];
  /** Words taken out of it are shown in another way (the agent's correction, KF D118). */
  isCorrection?: boolean;
}

/** The class a change's colours come from (change-colors.css). */
export const writerClass = (writer: Pick<Writer, 'kind'>): string =>
  writer.kind === 'agent' ? 'ptx-by-agent' : 'ptx-by-person';

/** Whose words are, for whoever points at them: `claude’s words, taken out by you`. */
export function writerTitle({ by, takenOutBy }: Omit<WrittenWords, 'text'>, me?: string): string {
  const isMe = (writer: Writer) => writer.kind !== 'agent' && writer.name === me;
  const name = (writer: Writer) => (isMe(writer) ? 'you' : writer.name || 'a person');
  const whose = isMe(by) ? 'Your words' : by.name ? `${by.name}’s words` : 'Words';
  return takenOutBy ? `${whose}, taken out by ${name(takenOutBy)}` : `${whose}`;
}

/** The commands a word is formatted with stand between the words of the text. */
const FORMAT = /^(?:\\(?:textbf|emph|textit|underline)\{|\})/;

/** Where `raw` comes next in `latex`, from `at`. */
function nextPlace(latex: string, raw: string, at: number): number | undefined {
  let place = at;
  while (place < latex.length && !latex.startsWith(raw, place)) {
    place += FORMAT.exec(latex.slice(place, place + 12))?.[0].length ?? 1;
  }
  return place < latex.length ? place : undefined;
}

/** A piece of a change's LaTeX, `at` to `until`, and the words of the text that show it. */
interface Shown {
  at: number;
  until: number;
  from: number;
  to: number;
  /** Letter by letter; a formula or a citation is one thing. */
  isText: boolean;
}

/** Where the LaTeX of a run's struck or new words is drawn, word by word. */
function shownOf(
  doc: PMNode,
  { drawnAt }: ExtractedTrackedRun,
  mark: 'pending_delete' | 'pending_insert',
  latex: string,
): Shown[] {
  const shown: Shown[] = [];
  let reached = 0;
  for (const { from, to } of drawnAt) {
    const node = doc.nodeAt(from);
    if (!node?.marks.some((one) => one.type.name === mark)) continue;
    const raw = node.isText ? (node.text ?? '') : String(node.attrs.raw ?? '');
    const at = nextPlace(latex, raw, reached);
    if (at === undefined) continue;
    reached = at + raw.length;
    shown.push({ at, until: reached, from, to, isText: node.isText });
  }
  return shown;
}

/** A part of a change where it is drawn. */
interface DrawnPart {
  words: WrittenWords;
  from: number;
  to: number;
}

/** The parts of a run's words where they are in `doc`, and those taken out where they were. */
function drawnParts(doc: PMNode, { run, edits }: WrittenRun): DrawnPart[] {
  const parts: DrawnPart[] = [];
  const draw = (all: readonly WrittenWords[], mark: 'pending_delete' | 'pending_insert') => {
    const latex = all.map((words) => (words.takenOutBy ? '' : words.text)).join('');
    const shown = shownOf(doc, run, mark, latex);
    let start = 0;
    for (const words of all) {
      if (words.takenOutBy) {
        // After the words before it, else before the first ones.
        const last = shown.filter(({ at }) => at < start).at(-1);
        const from = last
          ? last.isText
            ? Math.min(last.to, last.from + start - last.at)
            : last.to
          : (shown[0]?.from ?? run.drawnAt.at(-1)?.to);
        if (from !== undefined) parts.push({ words, from, to: from });
        continue;
      }
      const end = start + words.text.length;
      for (const { at, until, from, to, isText } of shown) {
        const [first, last] = [Math.max(start, at), Math.min(end, until)];
        if (first >= last) continue;
        const place = isText ? { from: from + first - at, to: from + last - at } : { from, to };
        parts.push({ words, ...place });
      }
      start = end;
    }
  };
  draw(
    edits.flatMap((edit) => edit.struck),
    'pending_delete',
  );
  draw(
    edits.flatMap((edit) => edit.put),
    'pending_insert',
  );
  return parts;
}

/** Words one put in and another took out again, struck where they were. */
export function takenOutElement(
  words: WrittenWords,
  me: string | undefined,
  render?: (el: HTMLElement, latex: string, isDisplayBlock: boolean) => void,
): HTMLElement {
  const span = document.createElement('span');
  span.className = `palimtex-rev-gone ${writerClass(words.takenOutBy ?? words.by)}`;
  span.title = writerTitle(words, me);
  if (render) render(span, words.text, false);
  else span.textContent = words.text;
  return span;
}

/**
 * The colours of every change drawn in the text, by who wrote each part. A mark that is in none of
 * the runs (a paragraph joined to another, an item put in a list) has those of the suggestion's
 * first writer, `firstWriterOf` its id.
 */
export function writerDecorations(
  doc: PMNode,
  runs: readonly WrittenRun[],
  options: {
    /** Whoever is looking. */
    me?: Writer;
    firstWriterOf: (revisionId: string) => Writer | undefined;
    /** Not in the clean view, which shows only what the Proposed PDF has. */
    showTakenOut: boolean;
    render?: (el: HTMLElement, latex: string, isDisplayBlock: boolean) => void;
  },
): Decoration[] {
  const { firstWriterOf, showTakenOut, render } = options;
  const me = options.me?.name;
  const decorations: Decoration[] = [];
  const done = new Set<number>();
  for (const written of runs) {
    for (const { from } of written.run.drawnAt) done.add(from);
    // One's own is in the colours a change has by itself.
    if (isAllBy(written.edits, options.me ?? { kind: 'human', name: '' })) continue;
    const parts = drawnParts(doc, written);
    parts.forEach(({ words, from, to }, index) => {
      if (words.takenOutBy) {
        if (!showTakenOut || written.isCorrection) return;
        decorations.push(
          Decoration.widget(from, () => takenOutElement(words, me, render), {
            side: -1,
            key: `gone-${written.run.op.from}-${index}-${words.text}`,
          }),
        );
        return;
      }
      decorations.push(
        Decoration.inline(from, to, {
          class: writerClass(words.by),
          title: writerTitle(words, me),
        }),
      );
    });
  }
  doc.descendants((node, pos) => {
    if (!node.isInline) return true;
    const mark = node.marks.find(({ type }) => type.name.startsWith('pending_'));
    const writer = !done.has(pos) && mark && firstWriterOf(String(mark.attrs.revisionId ?? ''));
    if (writer && writer.kind === 'agent') {
      decorations.push(
        Decoration.inline(pos, pos + node.nodeSize, {
          class: writerClass(writer),
          title: writerTitle({ by: writer }, me),
        }),
      );
    }
    return false;
  });
  return decorations;
}
