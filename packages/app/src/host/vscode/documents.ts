/**
 * Text documents, kept in the host because it has the file system. The text is a CodeMirror
 * `Text`, so source editors in the workbench follow it as `@codemirror/collab` clients: the
 * host is the authority, typing and the extension's `WorkspaceEdit`s are ordered updates, and
 * nothing typed is lost when both change the document at once. Unsaved, saved and changed on
 * disk follow VS Code: a document without unsaved changes reloads when its file changes.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ChangeSet, Text, type ChangeSpec } from '@codemirror/state';
import { isMarkdown } from '../../shared/open-with.js';
import type { DocUpdateDto, DocUpdatesParams, TextEditDto } from '../../shared/protocol.js';
import { offsetAfter } from '../../shared/text-edits.js';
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

/** Who wants to hear about a document's updates (the workbench's editors). */
export interface DocumentClients {
  updates(params: DocUpdatesParams): void;
  dirty(uri: Uri, dirty: boolean): void;
}

export class TextDocumentImpl {
  readonly uri: Uri;
  readonly fileName: string;
  readonly languageId: string;
  readonly isUntitled = false;
  readonly eolString: Eol;
  version = 1;
  isClosed = false;
  /** Updates applied since the document opened (`@codemirror/collab` version). */
  collabVersion = 0;
  private doc: Text;
  private cached: string | undefined;
  private savedText: string;
  /** The `version` of the saved text, and what each version since it (or before) changed. */
  private savedVersion = 1;
  private changed: { version: number; edits: TextEditDto[] }[] = [];
  /** Text on disk the last time it was read or written, to tell our own writes apart. */
  private diskText: string;
  /** Saves asked for and not over yet. */
  saving = 0;

  constructor(
    uri: Uri,
    raw: string,
    private readonly registry: DocumentRegistry,
  ) {
    this.uri = uri;
    this.fileName = uri.fsPath;
    this.languageId = languageIdFor(this.fileName);
    this.eolString = detectEol(raw);
    this.doc = Text.of(raw.split(/\r\n|\r|\n/));
    this.savedText = this.getText();
    this.diskText = raw;
  }

  get eol(): EndOfLine {
    return this.eolString === '\r\n' ? EndOfLine.CRLF : EndOfLine.LF;
  }

  get isDirty(): boolean {
    return this.getText() !== this.savedText;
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
    if (!this.isDirty) this.savedVersion = this.version;
    return contentChanges;
  }

  cmToPosition(pos: number): Position {
    const line = this.doc.lineAt(pos);
    return new Position(line.number - 1, pos - line.from);
  }

  /** `version`: the one `text` is of; typing goes on while it is written. */
  markSaved(text: string, raw: string, version = this.version): void {
    this.savedText = text;
    this.diskText = raw;
    this.savedVersion = this.isDirty ? version : this.version;
    this.changed = this.changed.filter((change) => change.version > version);
  }

  /** The file has other text now, under unsaved changes. */
  sawOnDisk(raw: string): void {
    this.diskText = raw;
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

  /** The file changed on disk: true when it differs from what we last read or wrote. */
  differsFromDisk(raw: string): boolean {
    return raw !== this.diskText;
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
  /** The last thing asked for with each document's file (`inTurn`), over once done or failed. */
  private readonly turns = new WeakMap<TextDocumentImpl, Promise<void>>();
  /** The reload of each document that waits for its turn. */
  private readonly reloads = new WeakMap<TextDocumentImpl, Promise<void>>();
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
    const promise = fs.promises.readFile(uri.fsPath, 'utf8').then((raw) => {
      this.opening.delete(key);
      const already = this.docs.get(key);
      if (already) return already;
      // As VS Code: a document of an app's own, or an archive, is no text to edit.
      if (raw.includes('\0')) throw new Error(`${path.basename(uri.fsPath)} is not a text file.`);
      const doc = new TextDocumentImpl(UriImpl.file(uri.fsPath), raw, this);
      this.docs.set(key, doc);
      this.watch(doc);
      this.onDidOpen.fire(doc);
      return doc;
    });
    promise.catch(() => this.opening.delete(key));
    this.opening.set(key, promise);
    return promise;
  }

  /** An editor (text editor or custom editor) started or stopped showing the document. */
  retain(doc: TextDocumentImpl): void {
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
    // Unsaved changes stay open (the workbench asks before closing their last editor).
    if (!doc.isDirty) this.close(doc);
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
    const shorter = Math.min(before.length, after.length);
    let from = 0;
    while (from < shorter && before[from] === after[from]) from++;
    let same = 0;
    while (same < shorter - from && before.at(-1 - same) === after.at(-1 - same)) same++;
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

  /** Said after the change that made it so: the page's places are then those of the text saved. */
  private tellDirty(doc: TextDocumentImpl, wasDirty: boolean): void {
    if (doc.isDirty !== wasDirty) this.clients?.dirty(doc.uri, doc.isDirty);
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
   * Save, revert and reload one at a time, in the order asked for. A write empties the file before
   * it fills it: read meanwhile, the file would empty the document, and the next save the paper.
   */
  private inTurn<T>(doc: TextDocumentImpl, act: () => Promise<T>): Promise<T> {
    const done = (this.turns.get(doc) ?? Promise.resolve()).then(act);
    const over = () => undefined;
    this.turns.set(doc, done.then(over, over));
    return done;
  }

  save(doc: TextDocumentImpl): Promise<boolean> {
    doc.saving++;
    return this.inTurn(doc, () => this.write(doc)).finally(() => doc.saving--);
  }

  private async write(doc: TextDocumentImpl): Promise<boolean> {
    if (doc.isClosed) return false;
    const text = doc.getText();
    const { version } = doc;
    await fs.promises.writeFile(doc.fileName, text, 'utf8');
    const wasDirty = doc.isDirty;
    doc.markSaved(text, text, version);
    // Changed while it was written, it is not saved.
    this.tellDirty(doc, wasDirty);
    this.onDidSave.fire(doc);
    return true;
  }

  /** Throw away unsaved changes: the text on disk again. */
  revert(doc: TextDocumentImpl): Promise<void> {
    return this.inTurn(doc, () => this.giveUp(doc));
  }

  private async giveUp(doc: TextDocumentImpl): Promise<void> {
    const raw = await fs.promises.readFile(doc.fileName, 'utf8');
    const text = doc.normalize(raw);
    doc.markSaved(text, raw);
    // All of it: nothing of what is given up is left, nor mixed with what is still being typed.
    if (doc.getText() !== text) this.replace(doc, inLines(raw));
    this.clients?.dirty(doc.uri, false);
    if (!this.refs.has(doc.uri.toString())) this.close(doc);
  }

  private watch(doc: TextDocumentImpl): void {
    // Watch the folder rather than the file: atomic writes replace the file, which ends a
    // watch on the file itself.
    const dir = path.dirname(doc.fileName);
    const name = path.basename(doc.fileName);
    const key = doc.uri.toString();
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_event, changed) => {
        if (changed && changed.toString() !== name) return;
        clearTimeout(this.reloadTimers.get(key));
        this.reloadTimers.set(
          key,
          setTimeout(() => void this.reloadIfChanged(doc), 120),
        );
      });
      watcher.on('error', () => this.unwatch(doc));
      this.watchers.set(key, watcher);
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
    const reload = this.inTurn(doc, () => {
      this.reloads.delete(doc);
      return this.reload(doc);
    });
    this.reloads.set(doc, reload);
    return reload;
  }

  private async reload(doc: TextDocumentImpl): Promise<void> {
    if (doc.isClosed) return;
    let raw: string;
    try {
      raw = await fs.promises.readFile(doc.fileName, 'utf8');
    } catch {
      return; // deleted or moved: keep the text, as VS Code does
    }
    if (!doc.differsFromDisk(raw)) return;
    const text = doc.normalize(raw);
    if (doc.isDirty) {
      // Unsaved changes win until the person saves or reverts; remember what disk has.
      doc.sawOnDisk(raw);
      return;
    }
    // Another program may be halfway through writing it; the save would then write that back.
    // Looked at again after the save: if that fails, the file still has the other text.
    if (doc.saving > 0 && text.length < doc.getText().length) {
      void this.reloadIfChanged(doc);
      return;
    }
    doc.markSaved(text, raw);
    if (doc.getText() !== text) this.replaceChanged(doc, inLines(raw));
  }

  dispose(): void {
    for (const doc of this.docs.values()) this.unwatch(doc);
  }
}
