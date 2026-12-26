/**
 * What the page, the host, the main process and the platform code say to each other about a
 * paper's Markdown files and pictures, and the names new files get. Markdown files are notes:
 * written here (KF D75), opened in an app of the person's choice (KF D61) or added by hand
 * (KF D76), never reviewed.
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

/** Pictures the window shows itself; a PDF has its own view. */
export function isPicture(file: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|avif|bmp|tiff?|heic)$/i.test(file);
}

/** Names Windows keeps for devices, and characters a file name cannot have there. */
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
// eslint-disable-next-line no-control-regex
const NOT_IN_A_NAME = /[\\/:*?"<>|\u0000-\u001f]+/g;

/** What was typed for a note, without `.md` and what no file name can have. */
export function noteName(typed: string): string {
  const name = typed
    .replace(/\.(md|markdown)\s*$/i, '')
    .replace(NOT_IN_A_NAME, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 80)
    .trim();
  return RESERVED.test(name) ? `${name} note` : name;
}

/** The file a note's name makes (KF D76); empty while there is none. */
export function noteFileName(typed: string): string {
  const name = noteName(typed);
  return name && `${name}.md`;
}

/** A folder as typed, as its path: `/` between, none at the end; empty for the paper's own. */
export function folderPath(typed: string): string {
  const path = typed
    .trim()
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/, '');
  return path === '.' ? '' : path.length > 1 ? path.replace(/\/+$/, '') : path;
}

/**
 * What was typed for a new file, as its path (KF D83): any name and ending, a slash for a folder,
 * without what no system takes. Empty while the file has no name yet.
 */
export function newFilePath(typed: string): string {
  const parts = typed.split(/[\\/]/).map((part) => {
    const name = part
      .replace(NOT_IN_A_NAME, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[\s.]+$/, '')
      .slice(0, 120);
    const [, stem = '', ending = ''] = /^([^.]*)(.*)$/.exec(name) ?? [];
    return RESERVED.test(stem) ? `${stem}_${ending}` : name;
  });
  return parts.at(-1) ? parts.filter(Boolean).join('/') : '';
}

/** What a name being typed for a new file should say besides, if anything. */
export function newFileHint(file: string): string {
  const name = file.split('/').at(-1)!;
  if (name.startsWith('.')) return 'Names that start with a dot are not listed here';
  return name.includes('.') ? '' : 'An ending says what it is: .md, .tex, .py';
}
