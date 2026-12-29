/**
 * Which changes of a file open in Document View are the person's own doing in this window, and
 * which came from outside, where ⌘Z stops and typing on the same words gives way (KF D192, D195).
 * The person's: what the view changed, what is typed in another editor of this window, and what
 * they accept here (`asOwnDoing`). Anything else read from the file is somebody else's: an agent's
 * or a co-author's accept, or another program that wrote it.
 */
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { isContained, readPaperText, sha256 } from '@palimtex/core';

/** The same however its lines end, which an editor may even out. */
const hashOf = (text: string): string => sha256(text.replace(/\r\n?/g, '\n'));

function hashOfFile(file: string): string | undefined {
  try {
    return hashOf(readPaperText(file));
  } catch {
    return undefined; // Gone, or not to be read now.
  }
}

/** So many accepts can wait for their text to be read, the newest ones. */
const WAITING = 20;

const open = new Set<ChangesByOthers>();

/** The changes of one file, from when its view is opened until `dispose`. */
export class ChangesByOthers {
  private times = 0;
  private text: string;
  /** The text when nothing was unsaved: typed back to that, it is saved too. */
  private saved: string | undefined;
  /** What the person's accepts made of the file, each from one text to another. */
  private accepts: { from: string; to: string }[] = [];

  constructor(private readonly document: vscode.TextDocument) {
    this.text = hashOf(document.getText());
    this.saved = document.isDirty ? undefined : this.text;
    open.add(this);
  }

  /** How often somebody else has changed it, up to the text it has now. */
  get count(): number {
    this.heard();
    return this.times;
  }

  get file(): string {
    return this.document.uri.fsPath;
  }

  /** The document was changed; `isByView`: by an edit made in the view. */
  heard(isByView = false): void {
    const now = hashOf(this.document.getText());
    const { isDirty } = this.document;
    if (now !== this.text) {
      const isOwn = isByView || isDirty || now === this.saved || this.isAccepted(this.text, now);
      if (!isOwn) this.times += 1;
      this.text = now;
    }
    if (!isDirty) this.saved = now;
  }

  /** The document was saved: the file may lack what was typed meanwhile. */
  wasSaved(): void {
    this.heard();
    if (this.document.isDirty) this.saved = hashOfFile(this.file);
  }

  accepted(from: string, to: string): void {
    this.accepts = [...this.accepts, { from, to }].slice(-WAITING);
  }

  /** Whether accepts alone lead from one text to the other: several can be read at once. */
  private isAccepted(from: string, to: string): boolean {
    let at = from;
    for (const [i, accept] of this.accepts.entries()) {
      if (accept.from === at) at = accept.to;
      if (at !== to) continue;
      this.accepts = this.accepts.slice(i + 1);
      return true;
    }
    return false;
  }

  dispose(): void {
    open.delete(this);
  }
}

/**
 * Do what the person asked for in this window that writes the paper's files, such as an accept:
 * use it for each, or Document View takes the new text for a change from outside.
 */
export function asOwnDoing<T>(projectRoot: string, act: () => T): T {
  const root = path.resolve(projectRoot);
  const before = [...open]
    .filter(({ file }) => isContained(root, file))
    .map((changes) => ({ changes, from: hashOfFile(changes.file) }));
  const note = () => {
    for (const { changes, from } of before) {
      const to = hashOfFile(changes.file);
      if (from !== undefined && to !== undefined && from !== to) changes.accepted(from, to);
    }
  };
  let done: T;
  try {
    done = act();
  } catch (error) {
    note(); // What follows an accept can fail, and the accept stands.
    throw error;
  }
  if (done instanceof Promise) return done.finally(note) as T;
  note();
  return done;
}
