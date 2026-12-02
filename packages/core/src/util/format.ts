/** A file size for people: "0 KB", "12 KB", "3.4 MB" (browser-safe). */
export function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(bytes > 0 ? 1 : 0, Math.round(bytes / 1024))} KB`;
}

/** A count with its word: "1 comment", "2 comments" (browser-safe). */
export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** The message of a thrown value: an Error's message, else the value as text (browser-safe). */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The local calendar day of `at` (`YYYY-MM-DD`, this computer's time zone): the day of a daily
 * text version, of an archive folder (`archive/<date>/`) and of a submission copy's folder.
 */
export function localDateKey(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** A stored UTC time as PalimTeX writes it (`Date.toISOString()`). */
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
/** A field holding a time: `at`, or a name ending in `At` (`createdAt`, `publishedAt`, …). */
const TIME_FIELD = /^at$|At$/;

/**
 * `value` with, on every object that has UTC time fields, a `localDates` object giving each of
 * those fields' local calendar day ({@link localDateKey}), so work can be grouped by the author's
 * day while stored times stay UTC. Returns a copy; plain objects and arrays only.
 */
export function withLocalDates<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item: unknown) => withLocalDates(item)) as T;
  if (
    value === null ||
    typeof value !== 'object' ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return value;
  }
  const out: Record<string, unknown> = {};
  const localDates: Record<string, string> = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    out[key] = withLocalDates(field);
    if (TIME_FIELD.test(key) && typeof field === 'string' && UTC_TIME.test(field)) {
      const at = new Date(field);
      if (!Number.isNaN(at.getTime())) localDates[key] = localDateKey(at);
    }
  }
  if (Object.keys(localDates).length > 0) out.localDates = localDates;
  return out as T;
}
