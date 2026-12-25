/**
 * Text documents, kept in the host because it has the file system. The text is a CodeMirror
 * `Text`, so source editors in the workbench follow it as `@codemirror/collab` clients: the
 * host is the authority, typing and the extension's `WorkspaceEdit`s are ordered updates, and
 * nothing typed is lost when both change the document at once. Unsaved, saved and changed on
 * disk follow VS Code: a document without unsaved changes reloads when its file changes, and a
 * change another program made is never written over unless the person says so.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ChangeSet, Text, type ChangeSpec } from '@codemirror/state';
import { isMarkdown } from '../../shared/open-with.js';
import type {
  DocUpdateDto,
  DocUpdatesParams,
  TextEditDto,
  WhoseText,
} from '../../shared/protocol.js';
import { offsetAfter } from '../../shared/text-edits.js';
import {
  DriveSilentError,
  OPEN_MS,
  isMissing,
  isStill,
  readTextFile,
  writeTextFile,
  type FileText,
} from './text-file.js';
import {
  EndOfLine,
  EventEmitter,
  Position,
  Range,
  type Uri,
  Uri as UriImpl,
  uriToDto,
  type WorkspaceEdit,
} from './types.js';

export type Eol = '\n' | '\r\n';

/** The line ending most lines use (LF when there are none), as VS Code picks on load. */
export function detectEol(raw: string): Eol {
  let crlf = 0;
  let lf = 0;
  for (let i = raw.indexOf('\n'); i >= 0; i = raw.indexOf('\n', i + 1)) {
    if (i > 0 && raw[i - 1] === '\r') crlf++;
    else lf++;
  }
  return crlf > lf ? '\r\n' : '\n';
}

/** Other kinds of text, by VS Code's names for them. */
const LANGUAGE_OF: Record<string, string> = {
  '.json': 'json',
  '.log': 'log',
  '.py': 'python',
  '.r': 'r',
  '.jl': 'julia',
  '.m': 'matlab',
  '.sh': 'shellscript',
  '.bash': 'shellscript',
  '.zsh': 'shellscript',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.java': 'java',
  '.lua': 'lua',
  '.sql': 'sql',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
};

export function languageIdFor(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.tex' || ext === '.sty' || ext === '.cls' || ext === '.ltx') return 'latex';
  if (ext === '.bib') return 'bibtex';
  if (isMarkdown(fileName)) return 'markdown';
  return LANGUAGE_OF[ext] ?? 'plaintext';
}

export interface TextLine {
  lineNumber: number;
  text: string;
  range: Range;
  rangeIncludingLineBreak: Range;
  firstNonWhitespaceCharacterIndex: number;
  isEmptyOrWhitespace: boolean;
}

export interface ContentChange {
  range: Range;
  rangeOffset: number;
  rangeLength: number;
  text: string;
}

export interface ChangeEvent {
  document: TextDocumentImpl;
  contentChanges: ContentChange[];
  reason: undefined;
}

/** A file's text with the line breaks an editor counts, one character each. */
const inLines = (raw: string): string => raw.replace(/\r\n|\r/g, '\n');

const editsOf = (changes: readonly ContentChange[]): TextEditDto[] =>
  changes.map(({ rangeOffset, rangeLength, text }) => ({
    at: rangeOffset,
    removed: rangeLength,
    added: text.length,
  }));

/** Two texts apart: where they begin to differ, and how much at their ends is the same. */
function difference(before: string, after: string): { from: number; same: number } {
  const shorter = Math.min(before.length, after.length);
  let from = 0;
  while (from < shorter && before[from] === after[from]) from++;
  let same = 0;
  while (same < shorter - from && before.at(-1 - same) === after.at(-1 - same)) same++;
  return { from, same };
}

/** Who wants to hear about a document's updates (the workbench's editors). */
export interface DocumentClients {
  updates(params: DocUpdatesParams): void;
  dirty(uri: Uri, dirty: boolean): void;
  /** The file began to be saved, or that is over: until then nothing showing it closes. */
  saving?(uri: Uri, saving: boolean): void;
  /** Another program changed the file under unsaved text: the person says which text it gets. */
  whoseText?(uri: Uri): Promise<WhoseText>;
}

/** Why a file was not saved, in words for the person. */
export class NotSavedError extends Error {}

/** Another program changes a file faster than it can be read. */
class StillChangingError extends Error {}

/** Why a save failed, told in words where they are known. */
function inWords(error: unknown, { fileName }: TextDocumentImpl): unknown {
  const why =
    error instanceof DriveSilentError
      ? 'the drive it is on does not answer. Your text is still here. Save again once the drive is back.'
      : error instanceof StillChangingError
        ? 'another program keeps changing it. Your text is still here. Save again in a moment.'
        : undefined;
  return why ? new NotSavedError(`${path.basename(fileName)} was not saved: ${why}`) : error;
}

/** How long a file changed by another program stays the same before it counts as finished. */
const QUIET_MS = 100;
/** An empty one is nearly always about to be filled. */
const EMPTY_MS = 2_000;
const quietFor = ({ raw }: FileText) => (raw === '' ? EMPTY_MS : QUIET_MS);
const isOlder = ({ mark }: FileText, ms: number) => Date.now() - mark.mtimeMs > ms;
/** How long a file that keeps changing is looked at. */
const CHANGING_MS = 5_000;

export class TextDocumentImpl {
  readonly uri: Uri;
  readonly fileName: string;
  readonly languageId: string;
  readonly isUntitled = false;
  eolString: Eol;
  version = 1;
  isClosed = false;
  /** Updates applied since the document opened (`@codemirror/collab` version). */
  collabVersion = 0;
  private doc: Text;
  private cached: string | undefined;
  /** What the person's unsaved changes were made to: the file's text as last saved or taken. */
  private savedText: string;
  /** The `version` of the saved text, and what each version since it (or before) changed. */
  private savedVersion = 1;
  private changed: { version: number; edits: TextEditDto[] }[] = [];
  /** The file as last read or written, and its text as this document would have it. */
  file: FileText;
  private onDisk: string;
  /** Text of another program the person said to write over. */
  private givenUp: string | undefined;
  /** The other text the person left as it is for now, and the last save asked for by then. */
  leftAsIs: { text: string; upTo: number } | undefined;
  /** Saves asked for so far, and those of them not over yet. */
  savesAsked = 0;
  saving = 0;
  /** Its drive did not answer the last time it was asked. */
  unanswered = false;
  /** No editor shows it any more. */
  unused = false;

  constructor(
    uri: Uri,
    file: FileText,
    private readonly registry: DocumentRegistry,
  ) {
    this.uri = uri;
    this.fileName = uri.fsPath;
    this.languageId = languageIdFor(this.fileName);
    this.eolString = detectEol(file.raw);
    this.doc = Text.of(file.raw.split(/\r\n|\r|\n/));
    this.savedText = this.getText();
    this.onDisk = this.savedText;
    this.file = file;
  }

  get eol(): EndOfLine {
    return this.eolString === '\r\n' ? EndOfLine.CRLF : EndOfLine.LF;
  }

  /** The file has other text, as far as is known. */
  get isDirty(): boolean {
    return !this.isOnDisk(this.getText());
  }

  isOnDisk(text: string): boolean {
    return text === this.onDisk;
  }

  /** Something here was changed and is in no file. */
  get hasOwnChanges(): boolean {
    return this.getText() !== this.savedText;
  }

  /** Another program gave the file a text that is not taken here, nor given up by the person. */
  get changedElsewhere(): boolean {
    return this.onDisk !== this.savedText && this.onDisk !== this.givenUp;
  }

  get lineCount(): number {
    return this.doc.lines;
  }

  /** The CodeMirror text (for clients attaching). */
  get cmText(): Text {
    return this.doc;
  }

  getText(range?: Range): string {
    if (!range) {
      this.cached ??= this.doc.sliceString(0, this.doc.length, this.eolString);
      return this.cached;
    }
    const valid = this.validateRange(range);
    return this.doc.sliceString(this.cmPos(valid.start), this.cmPos(valid.end), this.eolString);
  }

  lineAt(lineOrPosition: number | Position): TextLine {
    const lineNumber = typeof lineOrPosition === 'number' ? lineOrPosition : lineOrPosition.line;
    if (lineNumber < 0 || lineNumber >= this.doc.lines) throw new Error('Illegal value for `line`');
    const line = this.doc.line(lineNumber + 1);
    const firstNonWs = line.text.search(/\S/);
    const isLast = lineNumber === this.doc.lines - 1;
    return {
      lineNumber,
      text: line.text,
      range: new Range(lineNumber, 0, lineNumber, line.length),
      rangeIncludingLineBreak: isLast
        ? new Range(lineNumber, 0, lineNumber, line.length)
        : new Range(lineNumber, 0, lineNumber + 1, 0),
      firstNonWhitespaceCharacterIndex: firstNonWs < 0 ? line.length : firstNonWs,
      isEmptyOrWhitespace: firstNonWs < 0,
    };
  }

  /** Offset in `getText()` (line breaks count as `eol.length` characters). */
  offsetAt(position: Position): number {
    const valid = this.validatePosition(position);
    return this.cmPos(valid) + valid.line * (this.eolString.length - 1);
  }

  positionAt(offset: number): Position {
    const text = this.getText();
    const clamped = Math.max(0, Math.min(Math.floor(offset), text.length));
    // Binary search over line starts in string offsets.
    let lo = 0;
    let hi = this.doc.lines - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStartOffset(mid) <= clamped) lo = mid;
      else hi = mid - 1;
    }
    const line = this.doc.line(lo + 1);
    return new Position(lo, Math.min(clamped - this.lineStartOffset(lo), line.length));
  }

  validatePosition(position: Position): Position {
    if (position.line >= this.doc.lines) {
      const last = this.doc.line(this.doc.lines);
      return new Position(this.doc.lines - 1, last.length);
    }
    const line = this.doc.line(position.line + 1);
    return position.character > line.length ? new Position(position.line, line.length) : position;
  }

  validateRange(range: Range): Range {
    return new Range(this.validatePosition(range.start), this.validatePosition(range.end));
  }

  getWordRangeAtPosition(position: Position): Range | undefined {
    const line = this.lineAt(position.line).text;
    const re = /[\w\\]+/g;
    for (let m = re.exec(line); m; m = re.exec(line)) {
      if (m.index <= position.character && position.character <= m.index + m[0].length) {
        return new Range(position.line, m.index, position.line, m.index + m[0].length);
      }
    }
    return undefined;
  }

  save(): Promise<boolean> {
    return this.registry.save(this);
  }

  // -------------------------------------------------------------------------------------------
  // Used by the registry.

  /** CodeMirror position of a (valid) VS Code position. */
  cmPos(position: Position): number {
    const valid = this.validatePosition(position);
    return this.doc.line(valid.line + 1).from + valid.character;
  }

  private lineStartOffset(line: number): number {
    return this.doc.line(line + 1).from + line * (this.eolString.length - 1);
  }

  /** Apply a change set; returns the VS Code content changes (in the old document's terms). */
  applyChanges(changes: ChangeSet): ContentChange[] {
    const contentChanges: ContentChange[] = [];
    changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const start = this.cmToPosition(fromA);
      const end = this.cmToPosition(toA);
      const range = new Range(start, end);
      const rangeOffset = this.offsetAt(start);
      contentChanges.push({
        range,
        rangeOffset,
        rangeLength: this.offsetAt(end) - rangeOffset,
        text: inserted.sliceString(0, inserted.length, this.eolString),
      });
    });
    this.doc = changes.apply(this.doc);
    this.cached = undefined;
    this.version++;
    this.changed.push({ version: this.version, edits: editsOf(contentChanges) });
    // Typed here what the file has there: that is the saved text now.
    if (!this.isDirty) this.savedText = this.onDisk;
    if (!this.hasOwnChanges) this.savedVersion = this.version;
    return contentChanges;
  }

  cmToPosition(pos: number): Position {
    const line = this.doc.lineAt(pos);
    return new Position(line.number - 1, pos - line.from);
  }

  /** `version`: the one `text` is of; typing goes on while it is written. */
  markSaved(text: string, file: FileText, version = this.version): void {
    this.file = file;
    this.savedText = this.onDisk = text;
    this.givenUp = this.leftAsIs = undefined;
    this.savedVersion = this.isDirty ? version : this.version;
    this.changed = this.changed.filter((change) => change.version > version);
  }

  /** The file has other text now, under unsaved changes. */
  sawOnDisk(file: FileText): void {
    const text = this.normalize(file.raw);
    if (text === this.getText()) this.markSaved(text, file);
    else [this.file, this.onDisk] = [file, text];
  }

  /** The person gives up what the file has now for the text here. */
  writeOver(): void {
    this.givenUp = this.onDisk;
  }

  /** The line endings the file has now; the text counts them from here on. */
  followEol(eol: Eol): void {
    const inEol = (text: string) => text.split(this.eolString).join(eol);
    const [before, after] = [inEol(this.savedText), inEol(this.getText())];
    this.onDisk = inEol(this.onDisk);
    this.givenUp &&= inEol(this.givenUp);
    this.savedText = before;
    this.eolString = eol;
    this.cached = undefined;
    this.version++;
    // Counted anew: what differs from the saved text, as one change.
    const { from, same } = difference(before, after);
    const [removed, added] = [before.length - from - same, after.length - from - same];
    this.changed = [{ version: this.version, edits: [{ at: from, removed, added }] }];
    this.savedVersion = before === after ? this.version : this.version - 1;
  }

  /** What was changed since the text was the saved one, one entry for each update. */
  get unsavedEdits(): TextEditDto[][] {
    return this.changed
      .filter(({ version }) => version > this.savedVersion)
      .map(({ edits }) => edits);
  }

  /** Where an offset of the saved text is in the text as it is now. */
  offsetNow(saved: number): number {
    return offsetAfter(saved, this.unsavedEdits);
  }

  /** The text as `raw` would load (line endings normalized to this document's). */
  normalize(raw: string): string {
    return raw.split(/\r\n|\r|\n/).join(this.eolString);
  }

  get savedContent(): string {
    return this.savedText;
  }
}

/** Every open text document, their events, edits, saves and the editors following them. */
export class DocumentRegistry {
  private readonly docs = new Map<string, TextDocumentImpl>();
  private readonly opening = new Map<string, Promise<TextDocumentImpl>>();
  private readonly refs = new Map<string, number>();
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly reloadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last thing asked for with each file (`inTurn`), over once done or failed. */
  private readonly turns = new Map<string, Promise<void>>();
  /** The reload of each document that waits for its turn. */
  private readonly reloads = new WeakMap<TextDocumentImpl, Promise<void>>();
  /** Saves not over yet. */
  private readonly saves = new Set<Promise<void>>();
  /** Told once nobody is there to answer any more. */
  private leave: () => void = () => undefined;
  private readonly left = new Promise<WhoseText>((resolve) => {
    this.leave = () => resolve('later');
  });
  /** How time passes while a file is looked at; tests have their own. */
  pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  readonly onDidOpen = new EventEmitter<TextDocumentImpl>();
  readonly onDidChange = new EventEmitter<ChangeEvent>();
  readonly onDidSave = new EventEmitter<TextDocumentImpl>();
  readonly onDidClose = new EventEmitter<TextDocumentImpl>();
  clients: DocumentClients | undefined;

  get all(): TextDocumentImpl[] {
    return [...this.docs.values()];
  }

  get(uri: Uri): TextDocumentImpl | undefined {
    return this.docs.get(uri.toString());
  }

  /** Open (read) a file's document, or return it if open. */
  async open(uri: Uri): Promise<TextDocumentImpl> {
    const key = uri.toString();
    const existing = this.docs.get(key);
    if (existing) return existing;
    const pending = this.opening.get(key);
    if (pending) return pending;
    if (uri.scheme !== 'file') throw new Error(`Cannot open ${key}: only files are supported`);
    // Closed a moment ago, it may still be being saved.
    const turn = UriImpl.file(uri.fsPath).toString();
    const promise = this.inTurn(turn, () => this.readToOpen(uri.fsPath)).then((file) => {
      this.opening.delete(key);
      const already = this.docs.get(key);
      if (already) return already;
      // As VS Code: a document of an app's own, or an archive, is no text to edit.
      if (file.raw.includes('\0'))
        throw new Error(`${path.basename(uri.fsPath)} is not a text file.`);
      const doc = new TextDocumentImpl(UriImpl.file(uri.fsPath), file, this);
      this.docs.set(key, doc);
      this.watch(doc);
      this.onDidOpen.fire(doc);
      return doc;
    });
    promise.catch(() => this.opening.delete(key));
    this.opening.set(key, promise);
    return promise;
  }

  private async readToOpen(file: string): Promise<FileText> {
    const until = Date.now() + CHANGING_MS;
    for (;;) {
      const read = await readTextFile(file, OPEN_MS);
      // One just changed may be only half written; a new file is empty, and is not waited for long.
      if (read && (isOlder(read, QUIET_MS) || (await this.stays(file, read, QUIET_MS))))
        return { ...read, settled: true };
      if (Date.now() > until)
        throw new Error(`${path.basename(file)} is being changed by another program.`);
      if (!read) await this.pause(QUIET_MS);
    }
  }

  /** An editor (text editor or custom editor) started or stopped showing the document. */
  retain(doc: TextDocumentImpl): void {
    doc.unused = false;
    this.refs.set(doc.uri.toString(), (this.refs.get(doc.uri.toString()) ?? 0) + 1);
  }

  release(doc: TextDocumentImpl): void {
    const key = doc.uri.toString();
    const left = (this.refs.get(key) ?? 1) - 1;
    if (left > 0) {
      this.refs.set(key, left);
      return;
    }
    this.refs.delete(key);
    doc.unused = true;
    this.closeUnused(doc);
  }

  /**
   * Unsaved changes stay open (the workbench asks before closing their last editor), and so does
   * text on its way to the file: undone meanwhile, it is unsaved again once it is there.
   */
  private closeUnused(doc: TextDocumentImpl): void {
    if (doc.unused && !doc.isDirty && doc.saving === 0) this.close(doc);
  }

  private close(doc: TextDocumentImpl): void {
    const key = doc.uri.toString();
    if (this.docs.get(key) !== doc) return;
    this.docs.delete(key);
    this.unwatch(doc);
    doc.isClosed = true;
    this.onDidClose.fire(doc);
  }

  /** Apply a `WorkspaceEdit` (each document's edits at once, as one change). */
  async applyEdit(edit: WorkspaceEdit): Promise<boolean> {
    const entries = edit.entries();
    const docs = await Promise.all(entries.map(([uri]) => this.open(uri)));
    const plans: { doc: TextDocumentImpl; changes: ChangeSet }[] = [];
    for (let i = 0; i < entries.length; i++) {
      const doc = docs[i]!;
      const specs = entries[i]![1].map((textEdit) => ({
        from: doc.cmPos(textEdit.range.start),
        to: doc.cmPos(textEdit.range.end),
        insert: Text.of(textEdit.newText.split(/\r\n|\r|\n/)),
      }));
      // VS Code refuses a WorkspaceEdit whose ranges in one file overlap.
      const sorted = [...specs].sort((a, b) => a.from - b.from || a.to - b.to);
      if (sorted.some((spec, k) => k > 0 && spec.from < sorted[k - 1]!.to)) return false;
      plans.push({ doc, changes: ChangeSet.of(specs satisfies ChangeSpec[], doc.cmText.length) });
    }
    for (const { doc, changes } of plans) this.applyAuthorityChange(doc, changes, 'host');
    return true;
  }

  /** Give a document the file's text, all but `from` characters at its start and `same` at its end. */
  private replace(doc: TextDocumentImpl, text: string, from = 0, same = 0): void {
    const { length } = doc.cmText;
    const insert = Text.of(text.slice(from, text.length - same).split('\n'));
    const changes = ChangeSet.of({ from, to: length - same, insert }, length);
    this.applyAuthorityChange(doc, changes, 'disk');
  }

  /**
   * Give a document the file's text where it differs: as in VS Code, from the first difference to
   * the last, so a cursor before or after it stays there.
   */
  private replaceChanged(doc: TextDocumentImpl, after: string): void {
    const before = doc.cmText.toString();
    const { from, same } = difference(before, after);
    // Lines only put in or only taken out begin at the end of the line before them, so a cursor at
    // the start of the next line (on a heading) stays with that line.
    const lineBreak = before.lastIndexOf('\n', from - 1);
    const shared = before.slice(lineBreak, from);
    const removed = before.slice(from, before.length - same);
    const added = after.slice(from, after.length - same);
    const lines = removed && added ? '' : removed + added;
    if (lineBreak >= 0 && lines.endsWith(shared))
      this.replace(doc, after, lineBreak, same + shared.length);
    else this.replace(doc, after, from, same);
  }

  private applyAuthorityChange(doc: TextDocumentImpl, changes: ChangeSet, clientID: string): void {
    const before = doc.collabVersion;
    const wasDirty = doc.isDirty;
    const edits = this.applyAndAnnounce(doc, changes);
    doc.collabVersion++;
    this.clients?.updates({
      uri: uriToDto(doc.uri),
      version: before,
      updates: [{ clientID, changes: changes.toJSON() }],
      edits: [edits],
      saved: !doc.isDirty,
    });
    this.tellDirty(doc, wasDirty);
  }

  /**
   * Said after the change that made it so: the page's places are then those of the text saved.
   * Undone to what was saved, there is nothing unsaved left that keeps another program's text out.
   */
  private tellDirty(doc: TextDocumentImpl, wasDirty: boolean): void {
    if (doc.isDirty !== wasDirty) this.clients?.dirty(doc.uri, doc.isDirty);
    if (doc.changedElsewhere && !doc.hasOwnChanges) void this.reloadIfChanged(doc);
  }

  private applyAndAnnounce(doc: TextDocumentImpl, changes: ChangeSet): TextEditDto[] {
    const contentChanges = doc.applyChanges(changes);
    this.onDidChange.fire({ document: doc, contentChanges, reason: undefined });
    return editsOf(contentChanges);
  }

  /** A client's typing: accepted only on the current version (else it rebases and retries). */
  push(uri: Uri, version: number, updates: DocUpdateDto[]): boolean {
    const doc = this.get(uri);
    if (!doc || version !== doc.collabVersion) return false;
    const wasDirty = doc.isDirty;
    const accepted: DocUpdateDto[] = [];
    const edits: TextEditDto[][] = [];
    let saved = false;
    for (const update of updates) {
      const changes = ChangeSet.fromJSON(update.changes);
      edits.push(this.applyAndAnnounce(doc, changes));
      saved ||= !doc.isDirty;
      doc.collabVersion++;
      accepted.push(update);
    }
    this.clients?.updates({ uri: uriToDto(doc.uri), version, updates: accepted, edits, saved });
    this.tellDirty(doc, wasDirty);
    return true;
  }

  /**
   * Open, save, revert and reload one at a time for each file, in the order asked for: the app
   * never reads a file it is writing, nor writes one it is reading.
   */
  private inTurn<T>(key: string, act: () => Promise<T>): Promise<T> {
    const done = (this.turns.get(key) ?? Promise.resolve()).then(act);
    const over = () => {
      if (this.turns.get(key) === turn) this.turns.delete(key);
    };
    const turn = done.then(over, over);
    this.turns.set(key, turn);
    return done;
  }

  /**
   * Save a document: true once the file has its text. A file another program changed is not
   * written over: without unsaved changes its text is taken, else the person is asked, and false
   * says that both stay as they are. `unasked`: nobody asked for this save, so the person is not
   * asked a second time about the same change, and a file that is gone is not made again.
   */
  save(doc: TextDocumentImpl, { unasked = false } = {}): Promise<boolean> {
    const nth = ++doc.savesAsked;
    if (doc.saving++ === 0) this.clients?.saving?.(doc.uri, true);
    const saved = this.inTurn(doc.uri.toString(), () => this.write(doc, nth, unasked))
      .catch((error: unknown) => {
        throw inWords(error, doc);
      })
      .finally(() => {
        this.saves.delete(over);
        if (--doc.saving > 0) return;
        this.clients?.saving?.(doc.uri, false);
        this.closeUnused(doc);
      });
    const over = saved.then(
      () => undefined,
      () => undefined,
    );
    this.saves.add(over);
    return saved;
  }

  /** The window is gone: once every file being saved is, with nobody left to ask. */
  async finish(): Promise<void> {
    this.leave();
    await Promise.all(this.saves);
  }

  private async write(doc: TextDocumentImpl, nth: number, unasked: boolean): Promise<boolean> {
    let until = Date.now() + CHANGING_MS;
    while (!doc.isClosed) {
      // The text as it is now: what is typed from here on is for the next save.
      const text = doc.getText();
      const { version, savedContent } = doc;
      const isThere = await this.lookAgain(doc);
      if (doc.savedContent !== savedContent) continue; // another program's text was taken instead
      if (isThere && doc.changedElsewhere) {
        const left = doc.leftAsIs;
        if (left?.text === doc.file.raw && (unasked || nth <= left.upTo)) return false;
        const whose = await this.askWhose(doc);
        if (whose === 'later') {
          doc.leftAsIs = { text: doc.file.raw, upTo: doc.savesAsked };
          return false;
        }
        if (whose === 'mine') doc.writeOver();
        else this.takeWhole(doc);
        // It may have changed again while the person was asked.
        until = Date.now() + CHANGING_MS;
        continue;
      }
      if (!isThere && unasked) return false;
      if (!isThere || !doc.isOnDisk(text)) {
        const file = await writeTextFile(doc.fileName, text, isThere ? doc.file : undefined);
        if (!file && Date.now() > until) throw new StillChangingError();
        if (!file) continue;
        const wasDirty = doc.isDirty;
        doc.markSaved(text, file, version);
        // Changed while it was written, it is not saved.
        this.tellDirty(doc, wasDirty);
      }
      this.onDidSave.fire(doc);
      return true;
    }
    return false;
  }

  /** Before a save: what the file has now, taken where nothing is unsaved. False: it is gone. */
  private async lookAgain(doc: TextDocumentImpl): Promise<boolean> {
    const { fileName, file: seen } = doc;
    const same = await (seen.settled ? isStill(fileName, seen) : this.stays(fileName, seen));
    const file = same ? { ...seen, settled: true } : await this.look(doc, true);
    if (file) this.met(doc, file);
    return file !== undefined;
  }

  private async askWhose(doc: TextDocumentImpl): Promise<WhoseText> {
    const asked = this.clients?.whoseText?.(doc.uri).catch(() => 'later' as const);
    return asked ? Promise.race([asked, this.left]) : 'later';
  }

  /** Throw away unsaved changes: the text on disk again. */
  revert(doc: TextDocumentImpl): Promise<void> {
    return this.inTurn(doc.uri.toString(), async () => {
      // Of a file that is gone, or a drive that does not answer, what was last seen.
      const file = await this.look(doc, true).catch(() => undefined);
      if (file) this.followEol(doc, file);
      this.takeWhole(doc, file);
      if (!this.refs.has(doc.uri.toString())) this.close(doc);
    });
  }

  /** The file's text instead of all that is here. */
  private takeWhole(doc: TextDocumentImpl, file = doc.file): void {
    const text = doc.normalize(file.raw);
    doc.markSaved(text, file);
    // All of it: nothing of what is given up is left, nor mixed with what is still being typed.
    if (doc.getText() !== text) this.replace(doc, inLines(file.raw));
    this.clients?.dirty(doc.uri, false);
  }

  private watch(doc: TextDocumentImpl): void {
    // Watch the folder rather than the file: atomic writes replace the file, which ends a
    // watch on the file itself.
    const dir = path.dirname(doc.fileName);
    const name = path.basename(doc.fileName);
    const key = doc.uri.toString();
    const lookIn = (ms: number) => {
      clearTimeout(this.reloadTimers.get(key));
      this.reloadTimers.set(
        key,
        setTimeout(() => void this.reloadIfChanged(doc), ms),
      );
    };
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_event, changed) => {
        if (!changed || changed.toString() === name) lookIn(120);
      });
      watcher.on('error', () => this.unwatch(doc));
      this.watchers.set(key, watcher);
      // Nothing is heard of a change made after the file was read and before it was watched.
      lookIn(1000);
    } catch {
      // A folder that cannot be watched: the document just does not reload by itself.
    }
  }

  private unwatch(doc: TextDocumentImpl): void {
    const key = doc.uri.toString();
    this.watchers.get(key)?.close();
    this.watchers.delete(key);
    clearTimeout(this.reloadTimers.get(key));
    this.reloadTimers.delete(key);
  }

  /**
   * The file changed on disk: reload a document without unsaved changes. One that waits for its
   * turn will see this change too, so a save never waits behind more than that one.
   */
  reloadIfChanged(doc: TextDocumentImpl): Promise<void> {
    const waiting = this.reloads.get(doc);
    if (waiting) return waiting;
    const reload = this.inTurn(doc.uri.toString(), () => {
      this.reloads.delete(doc);
      return this.reload(doc);
    });
    this.reloads.set(doc, reload);
    return reload;
  }

  private async reload(doc: TextDocumentImpl): Promise<void> {
    if (doc.isClosed) return;
    // A save that waits asks a silent drive itself, and once is enough.
    if (doc.unanswered && doc.saving > 0) return;
    // Not to be read now: the text stays, and a save looks at the file itself.
    const file = await this.look(doc, !doc.hasOwnChanges, true).catch(() => undefined);
    if (!file || doc.isClosed) return;
    this.met(doc, file);
    this.closeUnused(doc);
  }

  /**
   * The file as it is now. `settled`: a text not seen before is read again until its file has
   * stopped changing, as another program may be halfway through writing it. Undefined when the
   * file is gone, or changes while it is read to be `reloaded` and a save waits to look itself.
   */
  private async look(
    doc: TextDocumentImpl,
    settled: boolean,
    reloaded = false,
  ): Promise<FileText | undefined> {
    const until = Date.now() + CHANGING_MS;
    try {
      for (;;) {
        const file = await readTextFile(doc.fileName);
        doc.unanswered = false;
        if (file && doc.file.settled && file.raw === doc.file.raw)
          return { ...file, settled: true };
        if (file && !settled) return file;
        // A reload comes when nothing was heard of the file for a while; its date says so too.
        const isOld = file && reloaded && isOlder(file, quietFor(file));
        if (file && (isOld || (await this.stays(doc.fileName, file))))
          return { ...file, settled: true };
        if (reloaded && doc.saving > 0) return undefined;
        if (Date.now() > until) throw new StillChangingError();
        if (!file) await this.pause(QUIET_MS);
      }
    } catch (error) {
      doc.unanswered = error instanceof DriveSilentError;
      if (isMissing(error)) return undefined; // deleted or moved: the text stays, as in VS Code
      throw error;
    }
  }

  private async stays(file: string, seen: FileText, quiet = quietFor(seen)): Promise<boolean> {
    for (let waited = 0; waited < quiet; waited += QUIET_MS) {
      await this.pause(QUIET_MS);
      if (!(await isStill(file, seen))) return false;
    }
    return true;
  }

  /** The file was read: its text is taken where nothing is unsaved, else it is remembered. */
  private met(doc: TextDocumentImpl, file: FileText): void {
    if (file.settled) this.followEol(doc, file);
    if (file.raw === doc.file.raw && file.settled && !doc.changedElsewhere) {
      doc.file = file;
      return;
    }
    if (!doc.hasOwnChanges && !file.settled) {
      // Undone while it was read.
      void this.reloadIfChanged(doc);
      return;
    }
    const wasDirty = doc.isDirty;
    if (doc.hasOwnChanges) {
      doc.sawOnDisk(file);
      this.tellDirty(doc, wasDirty);
      return;
    }
    const text = doc.normalize(file.raw);
    doc.markSaved(text, file);
    if (doc.getText() !== text) this.replaceChanged(doc, inLines(file.raw));
    else this.tellDirty(doc, wasDirty);
  }

  /** Another program gave the file other line endings: as in VS Code, the document has them too. */
  private followEol(doc: TextDocumentImpl, { raw }: FileText): void {
    const eol = detectEol(raw);
    if (eol === doc.eolString || !raw.includes('\n')) return;
    doc.followEol(eol);
    this.onDidChange.fire({ document: doc, contentChanges: [], reason: undefined });
    this.clients?.updates({
      uri: uriToDto(doc.uri),
      version: doc.collabVersion,
      updates: [],
      edits: [],
      saved: !doc.isDirty,
      eol,
    });
  }

  dispose(): void {
    for (const doc of this.docs.values()) this.unwatch(doc);
  }
}
