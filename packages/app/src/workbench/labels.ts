/** How the window writes file names and dates (no DOM, tested). */

/** The last part of a path, on any platform. */
export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** A path from the home folder as `~/…`, as Macs and Linux write it; others as they are. */
export function shortPath(path: string, home: string): string {
  return home.startsWith('/') && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** `Today`, `Yesterday`, else the date, with its year when it is not this one. */
export function dayLabel(date: Date, now = new Date()): string {
  const day = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((day(now) - day(date)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/** "1 comment", "3 comments". */
export function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
