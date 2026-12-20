/** Pictures of the paper's folder, each read once until files change beside it (no DOM). */
export class PictureCache {
  private readonly read = new Map<string, Promise<string | undefined>>();

  constructor(
    /** The picture of a path in the folder, as a data URL; undefined when there is none. */
    private readonly load: (relPath: string) => Promise<string | undefined>,
    /** A path in the folder as the system writes it, as the changed folders are named. */
    private readonly fsPathOf: (relPath: string) => string,
    private readonly kept = 60,
  ) {}

  get(relPath: string): Promise<string | undefined> {
    const known = this.read.get(relPath);
    if (known) return known;
    const loading = this.load(relPath).catch(() => undefined);
    this.read.set(relPath, loading);
    if (this.read.size > this.kept) this.read.delete(this.read.keys().next().value!);
    return loading;
  }

  /** Files changed in these folders; whether a picture read before may be another one now. */
  forget(dirs: readonly string[]): boolean {
    let forgotten = false;
    for (const relPath of [...this.read.keys()]) {
      const folder = relPath.split('/').slice(0, -1).join('/');
      if (dirs.includes(this.fsPathOf(folder))) forgotten = this.read.delete(relPath);
    }
    return forgotten;
  }
}
