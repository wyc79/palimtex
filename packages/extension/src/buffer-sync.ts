import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProgramMark, sha256, thisProgram, toPosix } from '@palimtex/core';

export interface EditorBufferEntry {
  isDirty: boolean;
  sha256: string;
  updatedAt: string;
}

export interface EditorBuffersFile {
  /** Who keeps the note, only where no editor holds the text any more once that program ended. */
  writtenBy?: ProgramMark;
  buffers: Record<string, EditorBufferEntry>;
}

/**
 * Tracks unsaved VS Code `TextDocument` buffers in `palimtex/state/editor-buffers.json`
 * so headless CLI/agent commands refuse stale writes while a buffer is dirty.
 */
export class EditorBufferRegistry {
  private readonly filePath: string;
  private buffers = new Map<string, EditorBufferEntry>();

  /** `endsWithProgram`: unsaved text is gone when this program ends, as in the desktop app. */
  constructor(
    private readonly projectRoot: string,
    private readonly opts: { endsWithProgram?: boolean } = {},
  ) {
    this.filePath = path.join(projectRoot, 'palimtex', 'state', 'editor-buffers.json');
  }

  private normalizeRel(relOrAbsPath: string): string {
    const abs = path.isAbsolute(relOrAbsPath)
      ? relOrAbsPath
      : path.resolve(this.projectRoot, relOrAbsPath);
    return toPosix(path.relative(this.projectRoot, abs));
  }

  private flush(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const data: EditorBuffersFile = {
      ...(this.opts.endsWithProgram ? { writtenBy: thisProgram() } : {}),
      buffers: Object.fromEntries(this.buffers.entries()),
    };
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomUUID().slice(0, 6)}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  markDirty(relOrAbsPath: string, content: string): void {
    const rel = this.normalizeRel(relOrAbsPath);
    this.buffers.set(rel, {
      isDirty: true,
      sha256: sha256(content),
      updatedAt: new Date().toISOString(),
    });
    this.flush();
  }

  markClean(relOrAbsPath: string, content?: string): void {
    const rel = this.normalizeRel(relOrAbsPath);
    if (content === undefined) {
      this.buffers.delete(rel);
    } else {
      this.buffers.set(rel, {
        isDirty: false,
        sha256: sha256(content),
        updatedAt: new Date().toISOString(),
      });
    }
    this.flush();
  }

  /** Whether it is noted here as not saved. */
  isDirty(relOrAbsPath: string): boolean {
    return this.buffers.get(this.normalizeRel(relOrAbsPath))?.isDirty === true;
  }

  remove(relOrAbsPath: string): void {
    const rel = this.normalizeRel(relOrAbsPath);
    if (this.buffers.delete(rel)) {
      this.flush();
    }
  }

  clearAll(): void {
    this.buffers.clear();
    if (fs.existsSync(this.filePath)) {
      fs.rmSync(this.filePath, { force: true });
    }
  }

  getBuffers(): Record<string, EditorBufferEntry> {
    return Object.fromEntries(this.buffers.entries());
  }
}
