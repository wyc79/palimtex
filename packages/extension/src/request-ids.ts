/** How many handled request IDs are remembered (the oldest are forgotten first). */
const REMEMBERED = 1000;

/**
 * Requests a webview may send twice, such as a Save clicked again while the host was busy: the
 * webview gives each request an ID, and the host acts on an ID once.
 */
export class HandledRequests {
  private readonly ids = new Set<string>();

  /** True the first time `id` is seen (it is then remembered); a request without an ID always runs. */
  first(id: string | undefined): boolean {
    if (id === undefined) return true;
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    if (this.ids.size > REMEMBERED) this.ids.delete(this.ids.values().next().value!);
    return true;
  }
}
