/** Document View in Editing without a browser (KF D137). */
import {
  AllSelection,
  type Command,
  EditorState,
  NodeSelection,
  TextSelection,
} from 'prosemirror-state';
import {
  type ProjectionResult,
  projectLatexToDoc,
  safeBackspace,
  safeDelete,
  safeEnterCommand,
} from '@palimtex/webview-doc';
import { createCaptionPlugin, editAfterCard, roomForWord } from '../../src/editing.js';
import { drawnAnew, formatsAfter, selectionAfter, textOfPage } from '../../src/redrawn.js';

/** Document View in Editing without a browser: keys, and the text drawn anew when it comes back. */
export class Page {
  proj: ProjectionResult;
  state: EditorState;

  constructor(source: string) {
    this.proj = projectLatexToDoc(source);
    this.state = this.newState();
  }
  private newState(): EditorState {
    return EditorState.create({ doc: this.proj.doc, plugins: [createCaptionPlugin()] });
  }
  get text(): string {
    return textOfPage(this.proj, this.state.doc);
  }
  get blocks(): string[] {
    return this.state.doc.children.map((node) => node.textContent);
  }
  /** The cursor at the start of `words`, or their end. */
  at(words: string, end = true): this {
    let at = -1;
    this.state.doc.descendants((node, pos) => {
      const index = node.isText ? node.text!.indexOf(words) : -1;
      if (at < 0 && index >= 0) at = pos + index + (end ? words.length : 0);
    });
    if (at < 0) throw new Error(`not on the page: ${words}`);
    return this.cursor(at);
  }
  cursor(at: number): this {
    const selection = TextSelection.create(this.state.doc, at);
    this.state = this.state.apply(this.state.tr.setSelection(selection));
    return this;
  }
  /** So many letters selected, from the start of `words`. */
  select(words: string, length = words.length): this {
    const { from } = this.at(words, false).state.selection;
    const { doc, tr } = this.state;
    this.state = this.state.apply(tr.setSelection(TextSelection.create(doc, from, from + length)));
    return this;
  }
  /** Some place of the text, `length` letters of its paragraph selected from there. */
  somewhere(at: number, length: number): this {
    const { doc, tr } = this.state;
    const $from = TextSelection.near(doc.resolve(at % (doc.content.size + 1))).$from;
    const to = Math.min($from.pos + length, $from.end());
    this.state = this.state.apply(tr.setSelection(TextSelection.create(doc, $from.pos, to)));
    return this;
  }
  run(command: Command): this {
    command(this.state, (tr) => (this.state = this.state.apply(tr)));
    return this;
  }
  type(words: string): this {
    const typed = ({ tr }: EditorState) => tr.insertText(words);
    this.state = this.state.apply(editAfterCard(this.state, typed) ?? typed(this.state));
    return this;
  }
  /** A word from an input method: the browser writes it where there is room for it. */
  compose(word: string): this {
    const room = roomForWord(this.state);
    if (room) this.state = this.state.apply(room);
    this.state = this.state.apply(this.state.tr.insertText(word));
    return this;
  }
  /** The next card after the cursor chosen, as the arrow keys do. */
  down(): this {
    const { doc, tr, selection } = this.state;
    let next: number | undefined;
    doc.forEach((node, pos) => {
      if (node.isAtom && pos >= selection.to) next ??= pos;
    });
    if (next !== undefined)
      this.state = this.state.apply(tr.setSelection(NodeSelection.create(doc, next)));
    return this;
  }
  choose(at: number): this {
    const { doc, tr } = this.state;
    this.state = this.state.apply(tr.setSelection(NodeSelection.create(doc, at)));
    return this;
  }
  all(): this {
    this.state = this.state.apply(this.state.tr.setSelection(new AllSelection(this.state.doc)));
    return this;
  }
  enter(): this {
    this.run(safeEnterCommand);
    return this;
  }
  backspace(): this {
    const { $from, from, empty } = this.state.selection;
    if (empty && $from.parentOffset > 0 && $from.nodeBefore?.isText)
      this.state = this.state.apply(this.state.tr.delete(from - 1, from));
    else this.run(safeBackspace);
    return this;
  }
  delete(): this {
    const { $from, from, empty } = this.state.selection;
    if (empty && $from.nodeAfter?.isText)
      this.state = this.state.apply(this.state.tr.delete(from, from + 1));
    else this.run(safeDelete);
    return this;
  }
  /** The text is back from the host, or is `text`, changed by others or by `made` here. */
  drawn(text = this.text, made?: Parameters<typeof drawnAnew>[2]): this {
    const { doc, selection } = this.state;
    const next = drawnAnew({ proj: this.proj, doc, cursor: selection.head }, text, made);
    const now = selectionAfter(this.state, next.proj.doc, next.cursor);
    const shown = this.state;
    this.proj = next.proj;
    this.state = this.newState();
    if (now) this.state = this.state.apply(this.state.tr.setSelection(now));
    const formats = made ? undefined : formatsAfter(shown, this.state);
    if (formats) this.state = this.state.apply(this.state.tr.setStoredMarks(formats));
    return this;
  }
}
