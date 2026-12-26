import { plural } from '@palimtex/core/browser';
import { writerClass } from '@palimtex/webview-doc';
import type { SidebarFormatChange, SidebarRevisionItem } from './protocol.js';

/** The lines of LaTeX a suggestion changes, as the file has them, in its writer's colours. */
export function drawSourceLines(diff: string, by?: { kind: string }): HTMLElement {
  const pre = document.createElement('pre');
  pre.className = 'ptx-sb-diff';
  if (by) pre.classList.add(writerClass({ kind: by.kind === 'agent' ? 'agent' : 'human' }));
  diff.split('\n').forEach((text, i) => {
    const isLine = /^[-+](?![-+]{2})/.test(text);
    const line = document.createElement(isLine ? (text.startsWith('-') ? 'del' : 'ins') : 'span');
    line.textContent = text;
    pre.append(...(i > 0 ? ['\n'] : []), line);
  });
  return pre;
}

/** How long each document is before and after, by its two PDFs: `Pages: 12 in the Original PDF, …`. */
export function pagesWords(pages: SidebarFormatChange['pages']): string[] {
  return pages.flatMap(({ label, now, proposed }) => {
    const words =
      now !== undefined && now === proposed
        ? `${now} in the Original and in the Proposed PDF`
        : [
            ...(now === undefined ? [] : [`${now} in the Original PDF`]),
            ...(proposed === undefined ? [] : [`${proposed} in the Proposed PDF`]),
          ].join(', ');
    if (!words) return [];
    const notYet = proposed === undefined ? '. The Proposed PDF does not show this change yet' : '';
    return [`Pages${pages.length > 1 ? ` of ${label}` : ''}: ${words}${notYet}`];
  });
}

/**
 * Another format of the paper on its one card (0.2 plan): what changes, by name, then why, then how
 * long the paper gets; `sources`: also the lines of LaTeX, file by file.
 */
export function drawFormatChange(
  format: SidebarFormatChange,
  rev: Pick<SidebarRevisionItem, 'explanation' | 'suggestedBy'>,
  sources: boolean,
): HTMLElement {
  const box = document.createElement('div');
  box.className = 'ptx-sb-format';
  const line = (className: string, text: string) => {
    const el = document.createElement('div');
    el.className = className;
    el.textContent = text;
    box.append(el);
  };
  for (const what of format.what) line('ptx-sb-format-what', what);
  if (rev.explanation) line('ptx-sb-why', rev.explanation);
  for (const pages of pagesWords(format.pages)) line('ptx-sb-format-pages', pages);
  if (sources) {
    for (const { relPath, diff } of format.sources) {
      line('ptx-sb-format-file', relPath);
      box.append(
        drawSourceLines(diff, { kind: rev.suggestedBy?.agent === false ? 'human' : 'agent' }),
      );
    }
  }
  return box;
}

/** What a format change is in one line, where a list has no room for more. */
export const formatWords = (format: SidebarFormatChange): string =>
  format.what.length > 2
    ? `${format.what[0]}, and ${plural(format.what.length - 1, 'more change')} of the format`
    : format.what.join('. ');
