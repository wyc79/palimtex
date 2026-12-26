/**
 * A text kept of a file (no DOM, tested): where it differs from the file as it is now, and putting
 * it back into the file as one change of the person's, which undo takes back.
 */
import {
  EditorState,
  RangeSetBuilder,
  Text,
  type Extension,
  type Transaction,
} from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { textChanges } from '@palimtex/core/browser';
import type { KeptBeforePutBack, UriDto } from '../shared/protocol.js';
import { baseName, count } from './labels.js';

/** One place where the two differ, in the kept text. */
export interface KeptMark {
  /** What only the kept text has; nothing between them where only the file has something. */
  from: number;
  to: number;
  /** What only the file has now. */
  gone: string;
}

/** What putting the kept text back would change in the file as it is now. */
export function keptMarks(now: string, kept: string): KeptMark[] {
  let moved = 0;
  return textChanges(now, kept).map(({ from, removed, inserted }) => {
    const at = from + moved;
    moved += inserted.length - removed.length;
    return { from: at, to: at + inserted.length, gone: removed };
  });
}

/** Text only the file has, shown where it would be. It is no text of the view: a copy has none of it. */
class GoneText extends WidgetType {
  constructor(private readonly gone: string) {
    super();
  }

  override eq(other: GoneText): boolean {
    return other.gone === this.gone;
  }

  override get lineBreaks(): number {
    return this.gone.split('\n').length - 1;
  }

  toDOM(): HTMLElement {
    const text = document.createElement('del');
    text.className = 'only-in-file';
    text.textContent = this.gone;
    return text;
  }
}

const onlyHere = Decoration.mark({ tagName: 'ins', class: 'only-in-kept' });

/** The marks, drawn over the kept text. */
export function markedText(marks: readonly KeptMark[]): Extension {
  const drawn = new RangeSetBuilder<Decoration>();
  for (const { from, to, gone } of marks) {
    if (gone) drawn.add(from, from, Decoration.widget({ widget: new GoneText(gone), side: -1 }));
    if (to > from) drawn.add(from, to, onlyHere);
  }
  return EditorView.decorations.of(drawn.finish());
}

/** What is said beside the marks. */
export const saysMarks = (places: number, file: string): string =>
  places === 0
    ? `${baseName(file)} has this text now.`
    : `${count(places, 'place')} ${places === 1 ? 'differs' : 'differ'} from ${baseName(file)} as it is now:`;

/**
 * The change that puts `after` in the place of `before`: one step of the person's own, which undo
 * takes back whole. Undefined when the editor has another text by now.
 */
export function putBackChange(
  state: EditorState,
  before: readonly string[],
  after: readonly string[],
): Transaction | undefined {
  if (!state.doc.eq(Text.of(before))) return undefined;
  const changes = textChanges(before.join('\n'), after.join('\n')).map(
    ({ from, removed, inserted }) => ({
      from,
      to: from + removed.length,
      insert: Text.of(inserted.split('\n')),
    }),
  );
  return state.update({
    changes,
    selection: { anchor: changes[0]?.from ?? 0 },
    userEvent: 'input.putback',
    scrollIntoView: true,
  });
}

/** What putting a kept text back needs of the window. */
export interface PutBackDeps {
  /** Its file, in the paper's folder. */
  file: string;
  /** Keep the text the file has now (`HostMethods.keptTextMakeRoom`). */
  makeRoom(): Promise<KeptBeforePutBack>;
  /** Show the file in Source. */
  openSource(file: string): Promise<SourceText | undefined>;
  /** Save it as the person does; whether it was. */
  save(uri: UriDto): Promise<boolean>;
}

/** The file's text in Source. */
export interface SourceText {
  readonly uri: UriDto;
  /** False when it is not `before` any more. */
  replaceText(before: readonly string[], after: readonly string[]): boolean;
}

/** Another program can change the file between the two steps; it is not raced for ever. */
const TRIES = 3;

/**
 * Put a kept text back: the text its file has is kept first, then the kept one takes its place in
 * Source, and it is saved as any change is. Why not, in words, where it cannot be; else whether
 * it is saved.
 */
export async function putBack(deps: PutBackDeps): Promise<{ whyNot: string } | { saved: boolean }> {
  for (let tried = 0; tried < TRIES; tried++) {
    const room = await deps.makeRoom();
    if ('whyNot' in room) return room;
    const source = await deps.openSource(deps.file);
    if (source?.replaceText(room.before, room.after)) {
      return { saved: await deps.save(source.uri) };
    }
  }
  return {
    whyNot: `${baseName(deps.file)} was not changed: another program keeps changing it. Try again in a moment.`,
  };
}
