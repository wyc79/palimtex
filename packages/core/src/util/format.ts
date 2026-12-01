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
