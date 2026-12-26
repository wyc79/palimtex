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

/** "a", "a and b", "a, b and c" (browser-safe). */
export const listed = (items: readonly string[]): string =>
  items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** "12 PDFs and 40 text versions": what a cleanup removed (browser-safe). */
export const pdfsAndVersions = ({ pdfs, versions }: { pdfs: number; versions: number }): string =>
  listed(
    [
      pdfs > 0 ? plural(pdfs, 'PDF') : '',
      versions > 0 ? plural(versions, 'text version') : '',
    ].filter(Boolean),
  ) || 'stored files';

/** The message of a thrown value: an Error's message, else the value as text (browser-safe). */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Where local days and times take their time zone from: undefined means the process's own
 * (`Date`'s getters). Core's Node entry sets it to the computer's zone for when Node's is
 * unknown (TZ set but empty, as VS Code may start its extension host); a browser keeps its own.
 */
let localTimeZoneSource: () => string | undefined = () => undefined;

/** Set where local days and times take their zone from (core's Node entry does, once). */
export function setLocalTimeZoneSource(source: () => string | undefined): void {
  localTimeZoneSource = source;
}

/** The time zone of local days and times (an IANA name), or undefined for the process's own. */
export function localTimeZone(): string | undefined {
  return localTimeZoneSource();
}

/** A local calendar day (`date`, `YYYY-MM-DD`) and clock time (two digits each). */
export interface LocalClock {
  date: string;
  hours: string;
  minutes: string;
  seconds: string;
}

const pad2 = (value: number) => String(value).padStart(2, '0');
const zoneFormats = new Map<string, Intl.DateTimeFormat | null>();

function zoneFormat(timeZone: string): Intl.DateTimeFormat | null {
  let format = zoneFormats.get(timeZone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
    } catch {
      format = null; // not a zone this runtime knows: the process's own stands
    }
    zoneFormats.set(timeZone, format);
  }
  return format;
}

/**
 * The one reading of a local day and time: `at` in `timeZone` (default {@link localTimeZone}),
 * else in the process's own zone. Every local day and time PalimTeX writes or reports comes from
 * here: archive folders and file times, daily text versions, submission folders, `localDates`.
 */
export function localClock(at: Date, timeZone: string | undefined = localTimeZone()): LocalClock {
  const format = timeZone ? zoneFormat(timeZone) : null;
  if (!format) {
    return {
      date: `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`,
      hours: pad2(at.getHours()),
      minutes: pad2(at.getMinutes()),
      seconds: pad2(at.getSeconds()),
    };
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(at)) parts[part.type] = part.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hours: parts.hour!,
    minutes: parts.minute!,
    seconds: parts.second!,
  };
}

/**
 * The local calendar day of `at` (`YYYY-MM-DD`, this computer's time zone, see
 * {@link localClock}): the day of a daily text version, of an archive folder
 * (`archive/<date>/`) and of a submission copy's folder.
 */
export function localDateKey(at: Date, timeZone: string | undefined = localTimeZone()): string {
  return localClock(at, timeZone).date;
}

/** The calendar day `days` after (or, negative, before) a `YYYY-MM-DD` day. */
export function shiftDateKey(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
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
