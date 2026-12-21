/** What a command writes, as a person and a model can read it, however much there is. */

/** Kept from the beginning and from the end once there is more than both. */
const KEPT_START = 20_000;
const KEPT_END = 100_000;

export class CommandOutput {
  private raw = '';
  private cut = false;

  add(chunk: string): void {
    this.raw += chunk;
    if (this.raw.length <= 2 * (KEPT_START + KEPT_END)) return;
    this.raw = this.raw.slice(0, KEPT_START) + this.raw.slice(-KEPT_END);
    this.cut = true;
  }

  /** The last of it, for the person to follow. */
  end(length: number): string {
    const text = asText(this.raw);
    return text.length > length ? `…${text.slice(1 - length)}` : text;
  }

  /** The beginning and the end, where what went wrong usually is. */
  startAndEnd(length: number): string {
    const text = asText(this.raw);
    if (text.length <= length && !this.cut) return text;
    const start = Math.floor(length / 4);
    return `${text.slice(0, start)}\n[… left out …]\n${text.slice(start - length)}`;
  }
}

/** Without colours and cursor moves, and of a progress bar only how it stands. */
function asText(raw: string): string {
  return (
    raw
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '')
      .replace(/\r+\n/g, '\n')
      .replace(/[^\n]*\r(?=[^\n])/g, '')
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .trim()
  );
}
