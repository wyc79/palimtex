/**
 * `ExtensionContext.workspaceState` and `globalState`: a JSON file per scope, written on every
 * update (the extension keeps comment drafts there, which must survive a restart).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export class FileMemento {
  private values: Record<string, unknown>;

  constructor(private readonly file: string) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      this.values = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      this.values = {};
    }
  }

  keys(): readonly string[] {
    return Object.keys(this.values);
  }

  get<T>(key: string, defaultValue?: T): T | undefined {
    return key in this.values ? (structuredClone(this.values[key]) as T) : defaultValue;
  }

  private writing: Promise<void> = Promise.resolve();

  /** Updates are written one after another, so the file always holds the latest values. */
  update(key: string, value: unknown): Promise<void> {
    if (value === undefined) delete this.values[key];
    else this.values[key] = structuredClone(value);
    const write = async () => {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.${process.pid}.tmp`;
      await fs.promises.writeFile(temp, JSON.stringify(this.values), 'utf8');
      await fs.promises.rename(temp, this.file);
    };
    this.writing = this.writing.then(write, write);
    return this.writing;
  }

  /** Wait for any pending atomic state writes to finish before the host process exits. */
  finish(): Promise<void> {
    return this.writing;
  }

  setKeysForSync(): void {
    // Nothing is synced between computers.
  }
}
