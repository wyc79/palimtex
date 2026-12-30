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
import { textChanges } from '@palimtex/core/browser';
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
  FolderGoneError,
  NotUtf8Error,
  OPEN_MS,
  QUIET_MS,
  bytesOf,
  clearOldDrafts,
  hasMark,
  howSeen,
  isExact,
  isMissing,
  isStill,
  isWrittenLate,
  onceAllWritten,
  onceAnswered,
  onceWrittenLate,
  quietFor,
  readTextFile,
  writeTextFile,
  type FileText,
  type Landed,
  type Written,
} from './text-file.js';
import { hostLog } from './runtime.js';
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
export const inLines = (raw: string): string => raw.replace(/\r\n|\r/g, '\n');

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
  /**
   * Another program changed the file under unsaved text: the person says which text it gets, and
   * is told whether the other one is `kept`.
   */
  whoseText?(uri: Uri, kept: boolean): Promise<WhoseText>;
  /** Whether a text of this file can be kept where the person finds it. */
  keepsText?(uri: Uri): Promise<boolean>;
  /** Keep a text of the file that is about to be written over or dropped; false: it is not kept. */
  keepText?(uri: Uri, bytes: Buffer, whose: 'mine' | 'theirs'): Promise<boolean>;
  /** The document can only be read, for the reason given; none: it can be changed again. */
  readOnly?(uri: Uri, why: string | undefined): void;
  /** Something the person has to know about a file. */
  tell?(uri: Uri, words: string): void;
}

/** Why a file was not saved, in words for the person. */
export class NotSavedError extends Error {}

/** Another program changes a file faster than it can be read. */
class StillChangingError extends Error {}

/** Words typed into a text whose letters are missing here: written, it would be without them. */
class LettersMissingError extends Error {}

/** Why a save failed, told in words where they are known. */
function inWords(error: unknown, { fileName }: TextDocumentImpl): unknown {
  const why =
    error instanceof DriveSilentError
      ? 'the drive it is on does not answer. Your text is still here. Save again once the drive is back.'
      : error instanceof StillChangingError
        ? 'another program keeps changing it. Your text is still here. Save again in a moment.'
        : error instanceof FolderGoneError
          ? `the folder it belongs in is not there now (${error.folder}). Your text is still here. Save again once the folder is back.`
          : error instanceof NotUtf8Error
            ? 'another program has saved it with letters that are not UTF-8, and saving your text over it would damage them. Your text is still here. Save the file as UTF-8 in the other program, then save again here.'
            : error instanceof LettersMissingError
              ? 'another program has saved it with letters that are not UTF-8, so its accented letters show as \uFFFD here, and saving this text would damage them. What you typed is still here. Copy it, close the file without saving, and put it in again once the file is saved as UTF-8.'
              : undefined;
  return why ? new NotSavedError(`${path.basename(fileName)} was not saved: ${why}`) : error;
}

/** Why a file is only shown, and what the person can do. */
export const onlyShown = (fileName: string): string =>
  `${path.basename(fileName)} can only be read here. It is not saved as UTF-8, the form PalimTeX writes: its accented letters show as \uFFFD, and changing it here would damage them. To edit it, save it as UTF-8 in another editor first.` +
  (languageIdFor(fileName) === 'latex'
    ? ' If it has a line like \\usepackage[latin1]{inputenc}, write utf8 there instead of latin1.'
    : '');

const sameBytes = (a: FileText, b: FileText) => a.bytes.equals(b.bytes);
const isOlder = ({ mark }: FileText, ms: number) => Date.now() - mark.mtimeMs > ms;
/** How long a file that keeps changing is looked at, by a save and when it is opened. */
const CHANGING_MS = 5_000;
const CHANGING_AT_OPEN_MS = 1_000;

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
  /** The file whose text was last saved or taken: a whole one. */
  savedFile: FileText;
  /** The file as last read or written, maybe half written, and its text as it would be here. */
  file: FileText;
  private onDisk: string;
  /** What a save not known to be done writes: a slow drive may have it in the file yet. */
  writing: { text: string; version: number } | undefined;
  /** Text of another program the person said to write over. */
  private givenUp: string | undefined;
  /** The other text the person left as it is for now, and the last save asked for by then. */
  leftAsIs: { bytes: Buffer; upTo: number } | undefined;
  /** Saves asked for so far, and those of them not over yet. */
  savesAsked = 0;
  saving = 0;
  /** Its drive did not answer the last time it was asked. */
  unanswered = false;
  /** Reloads in a row that could not read the file. */
  failedLooks = 0;
  /** The file is gone. */
  isMissing = false;
  /** The page was told that it can only be read. */
  toldReadOnly = false;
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
    this.file = this.savedFile = file;
    this.toldReadOnly = this.whyReadOnly !== undefined;
  }

  get eol(): EndOfLine {
    return this.eolString === '\r\n' ? EndOfLine.CRLF : EndOfLine.LF;
  }

  /** The file has other text, or is gone, as far as is known. */
  get isDirty(): boolean {
    return this.isMissing || !this.isOnDisk(this.getText());
  }

  /**
   * Why it can only be read: what is shown is not all there is in the file, so nothing written
   * from here could give it back.
   */
  get whyReadOnly(): string | undefined {
    return this.isLossy && !this.hasOwnChanges ? onlyShown(this.fileName) : undefined;
  }

  /** The text came from a file that is not UTF-8: letters of it are missing here. */
  get isLossy(): boolean {
    return !isExact(this.savedFile);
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

  /** The person was asked about the text the file has now, and left both as they are. */
  get isLeftAsIs(): boolean {
    return this.leftAsIs?.bytes.equals(this.file.bytes) ?? false;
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
    if (!this.isDirty) [this.savedText, this.savedFile] = [this.onDisk, this.file];
    if (!this.hasOwnChanges) this.savedVersion = this.version;
    return contentChanges;
  }

  cmToPosition(pos: number): Position {
    const line = this.doc.lineAt(pos);
    return new Position(line.number - 1, pos - line.from);
  }

  /** `version`: the one `text` is of; typing goes on while it is written. */
  markSaved(text: string, file: FileText, version = this.version): void {
    this.file = this.savedFile = file;
    this.savedText = this.onDisk = text;
    this.givenUp = this.leftAsIs = this.writing = undefined;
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
    this.writing = undefined;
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
  private readonly watchers = new Map<string, fs.FSWatcher[]>();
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
  private isLeft = false;
  /** The files the person is asked whether to save, or gave up; undefined: every one. */
  private readonly askedToSave = new Set<string | undefined>();
  /** A file has one number while it stays the same; not on every network drive (KF D130). */
  private inodesTell = true;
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
      void clearOldDrafts(doc.fileName);
      this.onDidOpen.fire(doc);
      return doc;
    });
    promise.catch(() => this.opening.delete(key));
    this.opening.set(key, promise);
    return promise;
  }

  private async readToOpen(file: string): Promise<FileText> {
    const until = Date.now() + CHANGING_AT_OPEN_MS;
    for (;;) {
      const read = await readTextFile(file, OPEN_MS);
      // One just changed may be only half written; a new file is empty, and is not waited for long.
      if (isOlder(read, QUIET_MS) || (await this.stays(file, read, QUIET_MS)))
        return { ...read, settled: true };
      // One that grows all the time, as a log does: what is there.
      if (Date.now() > until) return read;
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
   * text on its way to the file: undone meanwhile, it is unsaved again once it is there. One whose
   * file is gone was asked about too.
   */
  private closeUnused(doc: TextDocumentImpl): void {
    const isDone = !doc.isDirty || (doc.isMissing && !doc.hasOwnChanges);
    if (doc.unused && isDone && doc.saving === 0) this.close(doc);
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
    const locked = docs.filter((doc) => doc.whyReadOnly !== undefined);
    for (const doc of locked) {
      this.tellWhyReadOnly(doc);
      // The view that asked shows the change already: it is given the document again.
      this.onDidChange.fire({ document: doc, contentChanges: [], reason: undefined });
    }
    if (locked.length > 0) return false;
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

  /** Give a document the file's text whole. */
  private replace(doc: TextDocumentImpl, text: string): void {
    const { length } = doc.cmText;
    const insert = Text.of(text.split('\n'));
    this.applyAuthorityChange(doc, ChangeSet.of({ from: 0, to: length, insert }, length), 'disk');
  }

  /**
   * Give a document the file's text where it differs, so a cursor elsewhere stays there; lines put
   * in or taken out go with the line break before them, so one on the next line stays with it.
   */
  private replaceChanged(doc: TextDocumentImpl, after: string): void {
    const before = doc.cmText.toString();
    const changes = textChanges(before, after).map(({ from, removed, inserted }) => ({
      from,
      to: from + removed.length,
      insert: Text.of(inserted.split('\n')),
    }));
    this.applyAuthorityChange(doc, ChangeSet.of(changes, before.length), 'disk');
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
    this.tellReadOnly(doc); // typed before the page heard of it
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
   * says that both stay as they are. `unasked`: nobody asked for this save, so nothing is asked
   * either; where the person has to say something first, it is false: a file another program
   * changed, one that is gone, one a late write may still come to, or one they are asked whether to
   * save (`setAskedToSave`).
   */
  save(doc: TextDocumentImpl, { unasked = false } = {}): Promise<boolean> {
    // What the person did not save before the window closed, they may have given up.
    if (unasked && (this.isLeft || this.isAskedToSave(doc))) return Promise.resolve(false);
    const nth = ++doc.savesAsked;
    if (doc.saving++ === 0) this.clients?.saving?.(doc.uri, true);
    const saved = this.inTurn(doc.uri.toString(), () => this.write(doc, nth, unasked))
      .catch((error: unknown) => {
        // A reload that came meanwhile left it to the save to look at the file.
        if (doc.unanswered || error instanceof DriveSilentError) this.lookLater(doc, error);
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

  /**
   * The person is asked whether to save a file, or, as the window closes, every one (no `uri`).
   * Until that is over, which it never is for a window they close with Don't Save, only what they
   * ask for is written, also when a save by itself waits in line already; one that is being
   * written is written whole (KF D203).
   */
  setAskedToSave(isAsked: boolean, uri?: Uri): void {
    if (isAsked) this.askedToSave.add(uri?.toString());
    else this.askedToSave.delete(uri?.toString());
  }

  private isAskedToSave(doc: TextDocumentImpl): boolean {
    return this.askedToSave.has(undefined) || this.askedToSave.has(doc.uri.toString());
  }

  /** The window is gone: once every file being saved is, with nobody left to ask. */
  async finish(): Promise<void> {
    this.isLeft = true;
    this.leave();
    await Promise.all(this.saves);
    // One the drive takes late may be half in its file; the window waits only so long.
    await onceAllWritten();
  }

  private async write(doc: TextDocumentImpl, nth: number, unasked: boolean): Promise<boolean> {
    // Of a save the drive takes late, the file can have anything until that is over.
    const late = isWrittenLate(doc.fileName);
    if (late && unasked) return false;
    if (late) await onceWrittenLate(doc.fileName, late);
    let until = Date.now() + CHANGING_MS;
    let mayKeep = true;
    while (!doc.isClosed) {
      // The text as it is now: what is typed from here on is for the next save.
      const text = doc.getText();
      const { version, savedContent } = doc;
      const isThere = await this.lookAgain(doc);
      if (doc.savedContent !== savedContent) continue; // another program's text was taken instead
      if (isThere && doc.hasOwnChanges) {
        if (doc.isLossy) throw new LettersMissingError();
        if (!isExact(doc.file)) throw new NotUtf8Error(doc.fileName);
      }
      if (unasked && (!isThere || doc.changedElsewhere || this.isAskedToSave(doc))) return false;
      if (isThere && doc.changedElsewhere) {
        if (doc.isLeftAsIs && nth <= doc.leftAsIs!.upTo) return false;
        const kept = mayKeep && ((await this.clients?.keepsText?.(doc.uri)) ?? false);
        const whose = await this.askWhose(doc, kept);
        if (whose === 'later') {
          doc.leftAsIs = { bytes: doc.file.bytes, upTo: doc.savesAsked };
          return false;
        }
        if (kept && !(await this.keepOther(doc, whose))) {
          // It was said to be kept: the person is asked again, now that it is not.
          mayKeep = false;
          continue;
        }
        if (whose === 'mine') doc.writeOver();
        else this.takeWhole(doc);
        // It may have changed again while the person was asked.
        until = Date.now() + CHANGING_MS;
        continue;
      }
      if (!isThere || !doc.isOnDisk(text)) {
        const last = isThere ? doc.file : doc.savedFile;
        if (!doc.isLossy) doc.writing = { text, version };
        const { file, lost } = await writeTextFile(
          doc.fileName,
          // One whose letters are missing here is gone: it is put back as it was.
          doc.isLossy ? last.bytes : bytesOf(text, hasMark(last)),
          isThere ? last : undefined,
          this.pause,
          (landed) => this.wasWrittenLate(doc, landed),
        );
        if (lost) await this.tellLost(doc, lost);
        if (!file && Date.now() > until) throw new StillChangingError();
        if (!file || (doc.isLossy && text !== savedContent)) continue;
        const wasDirty = doc.isDirty;
        doc.markSaved(text, file, version);
        doc.isMissing = false;
        // Changed while it was written, it is not saved.
        this.tellDirty(doc, wasDirty);
      }
      this.onDidSave.fire(doc);
      return true;
    }
    return false;
  }

  /** A write that was said to have failed is over. */
  private wasWrittenLate(doc: TextDocumentImpl, landed: Landed): void {
    const name = path.basename(doc.fileName);
    if (landed === 'whole')
      this.clients?.tell?.(
        doc.uri,
        `${name} was saved after all: the drive took it late, and the file now has the text you tried to save. If another program changed the file in between, that change may be gone.`,
      );
    else if (landed === 'mixed')
      this.clients?.tell?.(
        doc.uri,
        `The drive took what you tried to save in ${name} late, after another program had changed the file. It may now have parts of both texts, or end too early. Look at it before you go on.`,
      );
    // Given up meanwhile, it is not missed.
    else if (landed === 'elsewhere' && doc.hasOwnChanges)
      this.clients?.tell?.(
        doc.uri,
        `Another program replaced or deleted ${name} while its drive did not answer, so the text you tried to save is not in it. Your text is still here, unsaved. Save again when you are ready.`,
      );
    // Closed and opened again meanwhile, it is another document that shows the file.
    void this.reloadIfChanged(this.get(doc.uri) ?? doc);
  }

  /** Before a save: what the file has now, taken where nothing is unsaved. False: it is gone. */
  private async lookAgain(doc: TextDocumentImpl): Promise<boolean> {
    const { fileName, file: seen } = doc;
    const same = await (seen.settled ? isStill(fileName, seen) : this.stays(fileName, seen));
    const file = same ? { ...seen, settled: true } : await this.look(doc, true);
    if (file) this.met(doc, file);
    return file !== undefined;
  }

  /** Another program's change came as the file was replaced, and could not be put back. */
  private async tellLost(doc: TextDocumentImpl, lost: NonNullable<Written['lost']>): Promise<void> {
    let kept = 0;
    for (const theirs of lost) if (theirs && (await this.keep(doc, theirs, 'theirs'))) kept++;
    this.clients?.tell?.(
      doc.uri,
      `Another program changed ${path.basename(doc.fileName)} at the very moment it was saved here. ` +
        (kept === 0
          ? 'What it wrote is not in the file any more.'
          : kept < lost.length
            ? 'What it wrote is not in the file any more, and only a part of that is kept: as an earlier version of the paper, listed under Compare with.'
            : 'What it wrote is not in the file, but is kept as an earlier version of the paper, listed under Compare with.'),
    );
  }

  /** Whether a text was kept as an earlier version of the paper. */
  private async keep(
    doc: TextDocumentImpl,
    bytes: Buffer,
    whose: 'mine' | 'theirs',
  ): Promise<boolean> {
    try {
      return (await this.clients?.keepText?.(doc.uri, bytes, whose)) ?? false;
    } catch (error) {
      hostLog(`${path.basename(doc.fileName)}: its other text was not kept (${String(error)})`);
      return false;
    }
  }

  /** Keep the text the person did not choose, before it is written over or dropped. */
  private async keepOther(doc: TextDocumentImpl, chosen: 'mine' | 'theirs'): Promise<boolean> {
    if (chosen === 'mine') return this.keep(doc, doc.file.bytes, 'theirs');
    // Something may still be written while it is kept.
    for (let kept: string | undefined; kept !== doc.getText();) {
      kept = doc.getText();
      if (!(await this.keep(doc, bytesOf(kept, hasMark(doc.file)), 'mine'))) return false;
    }
    return true;
  }

  private async askWhose(doc: TextDocumentImpl, kept: boolean): Promise<WhoseText> {
    const asked = this.clients?.whoseText?.(doc.uri, kept).catch(() => 'later' as const);
    return asked ? Promise.race([asked, this.left]) : 'later';
  }

  /** Throw away unsaved changes: the text on disk again. */
  revert(doc: TextDocumentImpl): Promise<void> {
    return this.inTurn(doc.uri.toString(), async () => {
      // While a late save is still landing, the file may have half of it.
      const isLanding = isWrittenLate(doc.fileName) !== undefined;
      const file = isLanding ? undefined : await this.look(doc, true).catch(() => undefined);
      if (file) this.followEol(doc, file);
      // Of a file that is gone, or cannot be read, the last whole text: what was seen of it since
      // may be half of what another program was writing.
      this.takeWhole(doc, file ?? doc.savedFile);
      if (!this.refs.has(doc.uri.toString())) this.close(doc);
    });
  }

  /** The file's text instead of all that is here. */
  private takeWhole(doc: TextDocumentImpl, file = doc.file): void {
    const text = doc.normalize(file.raw);
    doc.markSaved(text, file);
    // All of it: nothing of what is given up is left, nor mixed with what is still being typed.
    if (doc.getText() !== text) this.replace(doc, inLines(file.raw));
    this.clients?.dirty(doc.uri, doc.isDirty);
    this.tellReadOnly(doc);
  }

  /** Say why a document can only be read, where its view does not (or was asked to change it). */
  tellWhyReadOnly(doc: TextDocumentImpl): void {
    const why = doc.whyReadOnly;
    if (why !== undefined) this.clients?.tell?.(doc.uri, why);
  }

  /** The page shows a document that can only be read as such. */
  private tellReadOnly(doc: TextDocumentImpl): void {
    const why = doc.whyReadOnly;
    if ((why !== undefined) === doc.toldReadOnly) return;
    doc.toldReadOnly = why !== undefined;
    this.clients?.readOnly?.(doc.uri, why);
  }

  private watch(doc: TextDocumentImpl): void {
    const key = doc.uri.toString();
    const watchers: fs.FSWatcher[] = [];
    this.watchers.set(key, watchers);
    const lookIn = (ms: number, then?: () => void) => {
      clearTimeout(this.reloadTimers.get(key));
      this.reloadTimers.set(
        key,
        setTimeout(() => void this.reloadIfChanged(doc).then(then), ms),
      );
    };
    // Watch the folder rather than the file: atomic writes replace the file, which ends a
    // watch on the file itself.
    const watchIn = (file: string) => {
      try {
        const watcher = fs.watch(path.dirname(file), { persistent: false }, (_event, changed) => {
          if (!changed || changed.toString() === path.basename(file)) lookIn(120);
        });
        watcher.on('error', () => this.unwatch(doc));
        watchers.push(watcher);
      } catch {
        // A folder that cannot be watched: the document just does not reload by itself.
      }
    };
    watchIn(doc.fileName);
    // Behind a symbolic link, the file changes in another folder.
    const isLink = fs.promises.readlink(doc.fileName);
    void isLink
      .then(() => fs.promises.realpath(doc.fileName))
      .then((real) => this.watchers.get(key) === watchers && watchIn(real))
      .catch(() => undefined); // it is no link, or leads nowhere now
    // Nothing is heard of a change made after the file was read and before it was watched.
    lookIn(200, () => this.watchers.get(key) === watchers && lookIn(1000));
  }

  private unwatch(doc: TextDocumentImpl): void {
    const key = doc.uri.toString();
    for (const watcher of this.watchers.get(key) ?? []) watcher.close();
    this.watchers.delete(key);
    clearTimeout(this.reloadTimers.get(key));
    this.reloadTimers.delete(key);
  }

  /**
   * Asks for the date of each open file, and takes what another program wrote as its watcher
   * would have it taken: where nothing is unsaved (KF D130). The files whose text here is another
   * now; one that does not answer is asked again the next time.
   */
  async lookAtFiles(): Promise<string[]> {
    const looks = this.all.map(async (doc) => {
      const { file: seen, isMissing } = doc;
      // One that does not answer is taken for what it was.
      const how = await howSeen(doc.fileName, seen).catch(() => (isMissing ? 'gone' : 'as it was'));
      const isSame = how === 'as it was' || (how === 'renumbered' && !this.inodesTell);
      if ((isMissing ? how === 'gone' : isSame) || doc.saving > 0) return [];
      const before = doc.getText();
      await this.reloadIfChanged(doc);
      if (how === 'renumbered' && sameBytes(doc.file, seen)) this.inodesTell = false;
      return doc.getText() === before ? [] : [doc.fileName];
    });
    return (await Promise.all(looks)).flat();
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
    // While a late write goes on, the file can have anything of it; it is looked at after that.
    if (doc.isClosed || isWrittenLate(doc.fileName)) return;
    // A save that waits asks a silent drive itself, and once is enough.
    if (doc.unanswered && doc.saving > 0) return;
    try {
      const file = await this.look(doc, !doc.hasOwnChanges, true);
      if (!file || doc.isClosed) return;
      this.met(doc, file);
      this.closeUnused(doc);
    } catch {
      // Not to be read now: the text stays, and a save looks at the file itself.
    }
  }

  /** The file could not be read: again once its drive answers, or a few times in a while. */
  private lookLater(doc: TextDocumentImpl, error: unknown): void {
    if (++doc.failedLooks > 5) return;
    const later = error instanceof DriveSilentError ? onceAnswered(doc.fileName) : undefined;
    void (later ?? this.pause(1000)).then(() => this.reloadIfChanged(doc));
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
    for (let isMissed = false; ;) {
      try {
        const file = await readTextFile(doc.fileName);
        doc.unanswered = false;
        doc.failedLooks = 0;
        this.setMissing(doc, false);
        if (doc.file.settled && sameBytes(file, doc.file)) return { ...file, settled: true };
        if (!settled) return file;
        // A reload comes when nothing was heard of the file for a while; its date says so too.
        const isOld = reloaded && isOlder(file, quietFor(file.mark.size));
        if (isOld || (await this.stays(doc.fileName, file))) return { ...file, settled: true };
        if (reloaded && doc.saving > 0) return undefined;
        if (Date.now() > until) throw new StillChangingError();
      } catch (error) {
        doc.unanswered = error instanceof DriveSilentError;
        if (!isMissing(error)) {
          this.lookLater(doc, error);
          throw error;
        }
        // Deleted or moved: the text stays, and is in no file. Some programs save so, in two steps.
        if (isMissed) this.setMissing(doc, true);
        if (isMissed) return undefined;
        isMissed = true;
        await this.pause(QUIET_MS);
      }
    }
  }

  private setMissing(doc: TextDocumentImpl, isMissing: boolean): void {
    const wasDirty = doc.isDirty;
    doc.isMissing = isMissing;
    if (doc.isDirty !== wasDirty) this.clients?.dirty(doc.uri, doc.isDirty);
  }

  private async stays(
    file: string,
    seen: FileText,
    quiet = quietFor(seen.mark.size),
  ): Promise<boolean> {
    for (let waited = 0; waited < quiet; waited += QUIET_MS) {
      await this.pause(QUIET_MS);
      if (!(await isStill(file, seen))) return false;
    }
    return true;
  }

  /** The file was read: its text is taken where nothing is unsaved, else it is remembered. */
  private met(doc: TextDocumentImpl, file: FileText): void {
    if (file.settled) this.followEol(doc, file);
    if (sameBytes(file, doc.file) && file.settled && !doc.changedElsewhere) {
      doc.file = file;
      return;
    }
    if (!doc.hasOwnChanges && !file.settled) {
      // Undone while it was read.
      void this.reloadIfChanged(doc);
      return;
    }
    const wasDirty = doc.isDirty;
    const late = doc.writing;
    if (late && late.text === doc.normalize(file.raw)) {
      // Said not to be saved, as the drive took too long; it is by now.
      doc.markSaved(late.text, file, late.version);
      this.tellDirty(doc, wasDirty);
      return;
    }
    if (doc.hasOwnChanges) {
      doc.sawOnDisk(file);
      this.tellDirty(doc, wasDirty);
      return;
    }
    const text = doc.normalize(file.raw);
    doc.markSaved(text, file);
    if (doc.getText() !== text) this.replaceChanged(doc, inLines(file.raw));
    else this.tellDirty(doc, wasDirty);
    this.tellReadOnly(doc);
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
