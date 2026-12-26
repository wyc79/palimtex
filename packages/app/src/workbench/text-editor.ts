/**
 * The source editor: CodeMirror as a `@codemirror/collab` client of the host's copy of the
 * document. Typing goes to the host as ordered updates; the host's own changes (the
 * extension's `WorkspaceEdit`s, other editors on the same file, a reload from disk) come back
 * the same way, so every view of a file agrees with what the extension reads.
 */
import {
  collab,
  getSyncedVersion,
  receiveUpdates,
  sendableUpdates,
  type Update,
} from '@codemirror/collab';
import {
  bracketMatching,
  HighlightStyle,
  indentOnInput,
  StreamLanguage,
  type StreamParser,
  syntaxHighlighting,
} from '@codemirror/language';
import { c, cpp, java } from '@codemirror/legacy-modes/mode/clike';
import { javascript, json, typescript } from '@codemirror/legacy-modes/mode/javascript';
import { julia } from '@codemirror/legacy-modes/mode/julia';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { octave } from '@codemirror/legacy-modes/mode/octave';
import { python } from '@codemirror/legacy-modes/mode/python';
import { r } from '@codemirror/legacy-modes/mode/r';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { tags } from '@lezer/highlight';
import { highlightSelectionMatches } from '@codemirror/search';
import {
  ChangeSet,
  Compartment,
  EditorSelection,
  EditorState,
  Text,
  type Extension,
} from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import {
  HostMethods,
  type DocAttachResult,
  type DocUpdateDto,
  type DocUpdatesParams,
  type SelectionDto,
  type UriDto,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import type { EditStep } from '../shared/edit-keys.js';
import { editorKeys } from './editor-keys.js';
import type { FindIn } from './find.js';
import { findInSource, sourceFind } from './find-in-source.js';
import { putBackChange } from './kept-text-rules.js';
import { formattedMarkdown, picturesChanged, type MarkdownDeps } from './markdown-editor.js';
import { onlyRead } from './read-only.js';
import { cursorInFile, hasJumped, sourceCursor, visitOf } from './source-cursor.js';
import { changeBack, sourceHistory } from './source-history.js';

export interface TextEditorEvents {
  selection(editor: TextEditorView): void;
  /** The cursor went to another place, not by a key that moves it. */
  jumped(): void;
  save(editor: TextEditorView): void;
}

/** Colours of code, few and from the window's palette: commands, math and strings, comments. */
function codeHighlighting(dark: boolean): Extension {
  const c = dark
    ? { command: '#8ab0e6', comment: '#85858b', math: '#d9a14a', invalid: '#f08a8d' }
    : { command: '#2d5fa8', comment: '#6b6b6b', math: '#a15c07', invalid: '#b91c1c' };
  return syntaxHighlighting(
    HighlightStyle.define([
      { tag: [tags.tagName, tags.keyword], color: c.command },
      { tag: tags.comment, color: c.comment, fontStyle: 'italic' },
      { tag: [tags.special(tags.variableName), tags.string], color: c.math },
      { tag: tags.invalid, color: c.invalid },
    ]),
  );
}

const darkScheme = window.matchMedia('(prefers-color-scheme: dark)');

/** How each kind of file is read for its colours; any other is plain text. */
const LANGUAGES: Record<string, StreamParser<unknown>> = {
  latex: stex,
  bibtex: stex,
  python,
  r,
  julia,
  matlab: octave,
  shellscript: shell,
  javascript,
  typescript,
  json,
  c,
  cpp,
  java,
  lua,
  sql: standardSQL,
  yaml,
  toml,
};

export class TextEditorView {
  readonly element: HTMLDivElement;
  view: EditorView | undefined;
  languageId = 'plaintext';
  private eol: DocAttachResult['eol'] = '\n';
  /** The text as the host has it: without what is typed and still on its way there. */
  private hostText = Text.empty;
  private pushing = false;
  private readonly ready: Promise<void>;
  private pendingSelection: SelectionDto | undefined;
  private disposed = false;
  private readonly highlighting = new Compartment();
  /** The text as written, or a note shown formatted. */
  private readonly look = new Compartment();
  private readonly lock = new Compartment();
  private readonly onScheme = () =>
    this.view?.dispatch({
      effects: this.highlighting.reconfigure(codeHighlighting(darkScheme.matches)),
    });

  constructor(
    readonly editorId: string,
    readonly uri: UriDto,
    private readonly host: Pick<RpcEndpoint, 'request'>,
    private readonly events: TextEditorEvents,
    /** Given for a Markdown note: what its pictures and links need (KF D75). */
    private readonly note?: MarkdownDeps & { plain: boolean },
  ) {
    this.element = document.createElement('div');
    this.element.className = 'text-editor';
    darkScheme.addEventListener('change', this.onScheme);
    this.ready = this.attach();
  }

  get key(): string {
    return uriKey(this.uri);
  }

  private async attach(): Promise<void> {
    const doc = await this.host.request<DocAttachResult>(HostMethods.docAttach, { uri: this.uri });
    if (this.disposed) return;
    this.languageId = doc.languageId;
    this.eol = doc.eol;
    this.hostText = Text.of(doc.lines.length > 0 ? doc.lines : ['']);
    const sync = ViewPlugin.define(() => ({
      update: (update: ViewUpdate) => {
        if (update.docChanged) void this.push();
        if (update.selectionSet || update.docChanged) this.events.selection(this);
        if (update.transactions.some(hasJumped)) this.events.jumped();
      },
    }));
    const language = LANGUAGES[doc.languageId];
    this.view = new EditorView({
      parent: this.element,
      state: EditorState.create({
        doc: this.hostText,
        extensions: [
          collab({ startVersion: doc.version }),
          sourceCursor,
          sync,
          this.look.of(this.lookOf(this.note?.plain ?? true)),
          this.lock.of(doc.whyReadOnly ? onlyRead(doc.whyReadOnly) : []),
          highlightSpecialChars(),
          sourceHistory,
          drawSelection(),
          dropCursor(),
          EditorState.allowMultipleSelections.of(true),
          indentOnInput(),
          this.highlighting.of(codeHighlighting(darkScheme.matches)),
          bracketMatching(),
          rectangularSelection(),
          crosshairCursor(),
          highlightSelectionMatches(),
          sourceFind,
          EditorView.lineWrapping,
          language ? StreamLanguage.define(language) : [],
          keymap.of(editorKeys(() => this.events.save(this))),
        ],
      }),
    });
    if (this.pendingSelection) this.select(this.pendingSelection);
  }

  private lookOf(plain: boolean): Extension {
    return this.note && !plain
      ? formattedMarkdown(this.note)
      : [lineNumbers(), highlightActiveLineGutter(), highlightActiveLine()];
  }

  /** It can only be read, for the reason given; none: it can be changed again. */
  setReadOnly(why: string | undefined, more: Extension = []): void {
    this.view?.dispatch({ effects: this.lock.reconfigure(why ? [onlyRead(why), more] : []) });
  }

  /** Another text in the place of `before`, as the person's own change; false: it has not that one. */
  replaceText(before: readonly string[], after: readonly string[]): boolean {
    const change = this.view && putBackChange(this.view.state, before, after);
    if (change) this.view!.dispatch(change);
    return change !== undefined;
  }

  /** A note formatted, or as it is in the file. */
  setPlain(plain: boolean): void {
    if (!this.note || this.note.plain === plain) return;
    this.note.plain = plain;
    this.view?.dispatch({ effects: this.look.reconfigure(this.lookOf(plain)) });
  }

  /** Pictures of the folder may be other ones now. */
  refreshPictures(): void {
    if (this.note) this.view?.dispatch({ effects: picturesChanged.of(null) });
  }

  whenReady(): Promise<void> {
    return this.ready;
  }

  /** Send our changes the host has not seen; it takes them only on its current version. */
  private async push(): Promise<void> {
    const view = this.view;
    if (!view || this.pushing) return;
    const updates = sendableUpdates(view.state);
    if (updates.length === 0) return;
    this.pushing = true;
    try {
      await this.host.request<boolean>(HostMethods.docPush, {
        uri: this.uri,
        version: getSyncedVersion(view.state),
        updates: updates.map((update): DocUpdateDto => ({
          clientID: update.clientID,
          changes: update.changes.toJSON(),
        })),
      });
    } finally {
      this.pushing = false;
    }
    // Refused (someone else's update came first) or more typing meanwhile: the host's
    // broadcast has been received by now (ordered port), so whatever is left is rebased.
    if (sendableUpdates(view.state).length > 0) setTimeout(() => void this.push(), 0);
  }

  /** The host's ordered updates, ours included (they confirm what we sent). */
  receive(params: DocUpdatesParams): void {
    const view = this.view;
    if (!view) return;
    this.eol = params.eol ?? this.eol;
    const synced = getSyncedVersion(view.state);
    if (params.version > synced) {
      // Missed updates: should not happen on an ordered port. Start again from the host's copy.
      void this.reattach();
      return;
    }
    const fresh = params.updates.slice(synced - params.version);
    if (fresh.length === 0) return;
    const updates: Update[] = fresh.map((update) => ({
      clientID: update.clientID,
      changes: ChangeSet.fromJSON(update.changes),
    }));
    this.hostText = updates.reduce((text, { changes }) => changes.apply(text), this.hostText);
    view.dispatch(receiveUpdates(view.state, updates));
  }

  private async reattach(): Promise<void> {
    const view = this.view;
    if (!view) return;
    const [selection] = this.selections();
    view.destroy();
    this.view = undefined;
    this.pendingSelection = selection;
    await this.attach();
  }

  selections(): SelectionDto[] {
    const view = this.view;
    if (!view) return [];
    return view.state.selection.ranges.map((range) => ({
      anchor: this.position(range.anchor),
      active: this.position(range.head),
    }));
  }

  private position(offset: number): { line: number; character: number } {
    const line = this.view!.state.doc.lineAt(offset);
    return { line: line.number - 1, character: offset - line.from };
  }

  private offset(position: { line: number; character: number }): number {
    const doc = this.view!.state.doc;
    const lineNumber = Math.min(Math.max(position.line, 0), doc.lines - 1) + 1;
    const line = doc.line(lineNumber);
    return line.from + Math.min(Math.max(position.character, 0), line.length);
  }

  /** The extension set the selection (`editor.selection = …`, `showTextDocument({selection})`). */
  select(selection: SelectionDto, reveal = true): void {
    const view = this.view;
    if (!view) {
      this.pendingSelection = selection;
      return;
    }
    this.pendingSelection = undefined;
    const anchor = this.offset(selection.anchor);
    const head = this.offset(selection.active);
    view.dispatch({
      selection: EditorSelection.single(anchor, head),
      effects: reveal ? EditorView.scrollIntoView(head, { y: 'center' }) : [],
    });
  }

  reveal(range: { start: { line: number; character: number } }): void {
    const view = this.view;
    if (!view) return;
    view.dispatch({
      effects: EditorView.scrollIntoView(this.offset(range.start), { y: 'center' }),
    });
  }

  /** Bring a place of the text as it is here into sight. */
  revealOffset(at: number): void {
    this.view?.dispatch({ effects: EditorView.scrollIntoView(at, { y: 'center' }) });
  }

  /** Where the cursor is, as an offset in the file as the host has it. */
  cursor(): number | undefined {
    return this.view && cursorInFile(this.view.state, this.hostText, this.eol);
  }

  /** The same one as long as the person only types where they are. */
  visit(): symbol | undefined {
    return this.view && visitOf(this.view.state);
  }

  focus(): void {
    this.view?.focus();
  }

  hasFocus(): boolean {
    return this.view?.hasFocus ?? false;
  }

  /** Undo or redo, pressed beside the text. */
  changeBack(step: EditStep): void {
    if (!this.view) return;
    changeBack(step)(this.view);
    this.view.focus();
  }

  /** How ⌘F looks through the text; not before it is here. */
  get findIn(): FindIn | undefined {
    const { view } = this;
    const isLatex = this.languageId === 'latex';
    return view && ((tell, close) => findInSource(view, isLatex, tell, close));
  }

  dispose(): void {
    this.disposed = true;
    darkScheme.removeEventListener('change', this.onScheme);
    this.view?.destroy();
    this.view = undefined;
    this.element.remove();
  }
}

/** A URI's identity for matching tabs to documents. */
export function uriKey(uri: UriDto): string {
  return `${uri.scheme}://${uri.authority}${uri.path}`;
}
