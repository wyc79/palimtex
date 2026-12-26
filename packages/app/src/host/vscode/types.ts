/**
 * The value types of the VS Code API the extension uses: `Uri` (vscode-uri, VS Code's own
 * implementation), events, `Disposable`, positions and ranges, `WorkspaceEdit`, cancellation,
 * tab inputs and the enums. Behaviour follows VS Code's documented semantics.
 */
import { URI, Utils } from 'vscode-uri';
import type { PositionDto, RangeDto, SelectionDto, UriDto } from '../../shared/protocol.js';

// ---------------------------------------------------------------------------------------------
// Uri

/** VS Code's `Uri`: vscode-uri's `URI` with the static `joinPath` VS Code adds. */
export const Uri = Object.assign(URI, {
  joinPath: (base: URI, ...segments: string[]) => Utils.joinPath(base, ...segments),
});
export type Uri = URI;

export function uriToDto(uri: URI): UriDto {
  return {
    scheme: uri.scheme,
    authority: uri.authority,
    path: uri.path,
    query: uri.query,
    fragment: uri.fragment,
  };
}

export function uriFromDto(dto: UriDto): URI {
  return URI.from(dto);
}

// ---------------------------------------------------------------------------------------------
// Events and disposables

export type Event<T> = (
  listener: (event: T) => unknown,
  thisArgs?: unknown,
  disposables?: { dispose(): unknown }[],
) => Disposable;

export class Disposable {
  private disposed = false;
  constructor(private readonly callOnDispose: () => unknown) {}

  static from(...items: { dispose(): unknown }[]): Disposable {
    return new Disposable(() => {
      for (const item of items) item.dispose();
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.callOnDispose();
  }
}

/** VS Code's `EventEmitter`. */
export class EventEmitter<T> {
  private listeners: ((event: T) => unknown)[] = [];

  readonly event: Event<T> = (listener, thisArgs, disposables) => {
    const bound = thisArgs === undefined ? listener : listener.bind(thisArgs);
    this.listeners.push(bound);
    const disposable = new Disposable(() => {
      this.listeners = this.listeners.filter((l) => l !== bound);
    });
    disposables?.push(disposable);
    return disposable;
  };

  /** What each listener gives back: a promise from one that is not done with the event yet. */
  fire(event: T): unknown[] {
    return [...this.listeners].map((listener) => {
      try {
        return listener(event);
      } catch (error) {
        console.error('[palimtex-app] event listener failed', error);
        return undefined;
      }
    });
  }

  dispose(): void {
    this.listeners = [];
  }
}

// ---------------------------------------------------------------------------------------------
// Cancellation

export interface CancellationToken {
  isCancellationRequested: boolean;
  onCancellationRequested: Event<void>;
}

export class CancellationTokenSource {
  private readonly emitter = new EventEmitter<void>();
  readonly token: CancellationToken;
  private cancelled = false;

  constructor() {
    const cancelled = () => this.cancelled;
    this.token = {
      get isCancellationRequested() {
        return cancelled();
      },
      onCancellationRequested: this.emitter.event,
    };
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.emitter.fire();
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export const noCancellation: CancellationToken = new CancellationTokenSource().token;

// ---------------------------------------------------------------------------------------------
// Positions, ranges, selections

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {
    if (line < 0 || character < 0) throw new Error('Illegal argument: line or character < 0');
  }

  isBefore(other: Position): boolean {
    return this.line < other.line || (this.line === other.line && this.character < other.character);
  }

  isBeforeOrEqual(other: Position): boolean {
    return this.isBefore(other) || this.isEqual(other);
  }

  isAfter(other: Position): boolean {
    return !this.isBeforeOrEqual(other);
  }

  isAfterOrEqual(other: Position): boolean {
    return !this.isBefore(other);
  }

  isEqual(other: Position): boolean {
    return this.line === other.line && this.character === other.character;
  }

  compareTo(other: Position): number {
    return this.isBefore(other) ? -1 : this.isEqual(other) ? 0 : 1;
  }

  translate(lineDelta = 0, characterDelta = 0): Position {
    return new Position(this.line + lineDelta, this.character + characterDelta);
  }

  with(line = this.line, character = this.character): Position {
    return new Position(line, character);
  }
}

export class Range {
  readonly start: Position;
  readonly end: Position;

  constructor(start: Position, end: Position);
  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number);
  constructor(a: Position | number, b: Position | number, c?: number, d?: number) {
    const start = typeof a === 'number' ? new Position(a, b as number) : a;
    const end = typeof a === 'number' ? new Position(c!, d!) : (b as Position);
    if (end.isBefore(start)) {
      this.start = end;
      this.end = start;
    } else {
      this.start = start;
      this.end = end;
    }
  }

  get isEmpty(): boolean {
    return this.start.isEqual(this.end);
  }

  get isSingleLine(): boolean {
    return this.start.line === this.end.line;
  }

  contains(target: Position | Range): boolean {
    if (target instanceof Range) return this.contains(target.start) && this.contains(target.end);
    return target.isAfterOrEqual(this.start) && target.isBeforeOrEqual(this.end);
  }

  isEqual(other: Range): boolean {
    return this.start.isEqual(other.start) && this.end.isEqual(other.end);
  }

  with(start = this.start, end = this.end): Range {
    return new Range(start, end);
  }
}

export class Selection extends Range {
  readonly anchor: Position;
  readonly active: Position;

  constructor(anchor: Position, active: Position);
  constructor(
    anchorLine: number,
    anchorCharacter: number,
    activeLine: number,
    activeCharacter: number,
  );
  constructor(a: Position | number, b: Position | number, c?: number, d?: number) {
    const anchor = typeof a === 'number' ? new Position(a, b as number) : a;
    const active = typeof a === 'number' ? new Position(c!, d!) : (b as Position);
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }

  get isReversed(): boolean {
    return this.active.isBefore(this.anchor);
  }
}

export const positionToDto = (p: Position): PositionDto => ({
  line: p.line,
  character: p.character,
});
export const rangeToDto = (r: Range): RangeDto => ({
  start: positionToDto(r.start),
  end: positionToDto(r.end),
});
export const selectionToDto = (s: Selection): SelectionDto => ({
  anchor: positionToDto(s.anchor),
  active: positionToDto(s.active),
});
export const selectionFromDto = (s: SelectionDto): Selection =>
  new Selection(s.anchor.line, s.anchor.character, s.active.line, s.active.character);

// ---------------------------------------------------------------------------------------------
// Edits

export class TextEdit {
  constructor(
    readonly range: Range,
    readonly newText: string,
  ) {}
  static replace(range: Range, newText: string): TextEdit {
    return new TextEdit(range, newText);
  }
  static insert(position: Position, newText: string): TextEdit {
    return new TextEdit(new Range(position, position), newText);
  }
  static delete(range: Range): TextEdit {
    return new TextEdit(range, '');
  }
}

export class WorkspaceEdit {
  private readonly edits: { uri: URI; edit: TextEdit }[] = [];

  get size(): number {
    return new Set(this.edits.map((entry) => entry.uri.toString())).size;
  }

  replace(uri: URI, range: Range, newText: string): void {
    this.edits.push({ uri, edit: new TextEdit(range, newText) });
  }

  insert(uri: URI, position: Position, newText: string): void {
    this.edits.push({ uri, edit: new TextEdit(new Range(position, position), newText) });
  }

  delete(uri: URI, range: Range): void {
    this.edits.push({ uri, edit: new TextEdit(range, '') });
  }

  set(uri: URI, edits: TextEdit[]): void {
    for (let i = this.edits.length - 1; i >= 0; i--) {
      if (this.edits[i]!.uri.toString() === uri.toString()) this.edits.splice(i, 1);
    }
    for (const edit of edits) this.edits.push({ uri, edit });
  }

  has(uri: URI): boolean {
    return this.edits.some((entry) => entry.uri.toString() === uri.toString());
  }

  get(uri: URI): TextEdit[] {
    return this.edits.filter((e) => e.uri.toString() === uri.toString()).map((e) => e.edit);
  }

  entries(): [URI, TextEdit[]][] {
    const byUri = new Map<string, [URI, TextEdit[]]>();
    for (const { uri, edit } of this.edits) {
      const key = uri.toString();
      const entry = byUri.get(key) ?? [uri, []];
      entry[1].push(edit);
      byUri.set(key, entry);
    }
    return [...byUri.values()];
  }
}

// ---------------------------------------------------------------------------------------------
// Tab inputs

export class TabInputText {
  constructor(readonly uri: URI) {}
}

export class TabInputCustom {
  constructor(
    readonly uri: URI,
    readonly viewType: string,
  ) {}
}

export class TabInputWebview {
  constructor(readonly viewType: string) {}
}

// ---------------------------------------------------------------------------------------------
// Enums and constants

export enum ViewColumn {
  Active = -1,
  Beside = -2,
  One = 1,
  Two = 2,
  Three = 3,
  Four = 4,
  Five = 5,
  Six = 6,
  Seven = 7,
  Eight = 8,
  Nine = 9,
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3,
}

export enum QuickPickItemKind {
  Separator = -1,
  Default = 0,
}

export enum EndOfLine {
  LF = 1,
  CRLF = 2,
}

export enum TextEditorRevealType {
  Default = 0,
  InCenter = 1,
  InCenterIfOutsideViewport = 2,
  AtTop = 3,
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

export enum ExtensionMode {
  Production = 1,
  Development = 2,
  Test = 3,
}

export class ThemeIcon {
  constructor(readonly id: string) {}
}

export class ThemeColor {
  constructor(readonly id: string) {}
}

/** `QuickInputButtons.Back`: compared by identity, as in VS Code. */
export const QuickInputButtons = {
  Back: { iconPath: new ThemeIcon('arrow-left'), tooltip: 'Back' },
};
