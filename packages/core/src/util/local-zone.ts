import * as fs from 'node:fs';

/** Where the computer names its zone: a link into zoneinfo, else (Debian) a file naming it. */
export interface SystemZonePaths {
  /** Default `/etc/localtime` (macOS and Linux: a link to `…/zoneinfo/<Area>/<City>`). */
  localtimePath?: string;
  /** Default `/etc/timezone` (the zone's name, one line). */
  timezonePath?: string;
}

/** A zone name this runtime knows, else undefined. */
function knownZone(name: string | undefined): string | undefined {
  if (!name) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return name;
  } catch {
    return undefined;
  }
}

function zoneOfLink(file: string): string | undefined {
  try {
    const target = fs.readlinkSync(file).replace(/\\/g, '/');
    const match = /(?:^|\/)zoneinfo\/(?:posix\/|right\/)?(.+)$/.exec(target);
    return knownZone(match?.[1]);
  } catch {
    return undefined;
  }
}

function zoneOfFile(file: string): string | undefined {
  try {
    return knownZone(fs.readFileSync(file, 'utf8').trim());
  } catch {
    return undefined;
  }
}

let systemZone: { zone: string | undefined } | undefined;

/**
 * The computer's own time zone, read from the system rather than the process: the target of
 * `/etc/localtime` (`…/zoneinfo/America/Los_Angeles`), else `/etc/timezone`; undefined when
 * neither names a zone (Windows, a container without either). Read once per process.
 */
export function systemTimeZone(paths: SystemZonePaths = {}): string | undefined {
  const given = paths.localtimePath !== undefined || paths.timezonePath !== undefined;
  if (!given && systemZone) return systemZone.zone;
  const zone =
    zoneOfLink(paths.localtimePath ?? '/etc/localtime') ??
    zoneOfFile(paths.timezonePath ?? '/etc/timezone');
  if (!given) systemZone = { zone };
  return zone;
}

let processZone: { tz: string | undefined; zone: string | undefined } | undefined;

/**
 * The zone local days and times use in Node: undefined (the process's own) while Node knows its
 * zone, from a TZ set on purpose (`UTC`, `Asia/Tokyo`) or from the system; the computer's zone
 * ({@link systemTimeZone}) when Node's is unknown, as when TZ is set but empty (Node then runs
 * in UTC and names its zone `Etc/Unknown`). Read again whenever TZ changes.
 */
export function nodeLocalTimeZone(): string | undefined {
  const tz = process.env.TZ;
  if (processZone && processZone.tz === tz) return processZone.zone;
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone = own && own !== 'Etc/Unknown' ? undefined : systemTimeZone();
  processZone = { tz, zone };
  return zone;
}
