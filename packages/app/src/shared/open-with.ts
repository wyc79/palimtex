/**
 * Markdown in an app of the person's choice (KF D61): what the page, the main process and the
 * platform code say to each other about it. A paper's Markdown files are notes: edited here as
 * plain text, or in another app, never reviewed.
 */

/** An app on this computer that opens a kind of file. */
export interface InstalledApp {
  /** Where the app is. */
  id: string;
  name: string;
}

/** The choice that asks for an app that is not listed. */
export const OTHER_APP = 'other';

export function isMarkdown(file: string): boolean {
  return /\.(md|markdown)$/i.test(file);
}
