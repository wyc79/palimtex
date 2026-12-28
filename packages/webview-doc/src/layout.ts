/**
 * How the Document View shows what LaTeX only lays out: the names of layout environments, the
 * size of an image among the words, rows of images and centred text (KF-D72). No page layout:
 * columns follow one another.
 */
import type { Node as PMNode } from 'prosemirror-model';
import { Decoration } from 'prosemirror-view';
import { findIncludeGraphics } from '@palimtex/core/browser';

const LAYOUT_NAMES: Record<string, string> = {
  minipage: 'Box',
  adjustwidth: 'Text with its own margins',
  spacing: 'Text with its own line spacing',
  singlespace: 'Single-spaced text',
  onehalfspace: 'One-and-a-half-spaced text',
  doublespace: 'Double-spaced text',
  landscape: 'Landscape page',
  sloppypar: 'Text with loose lines',
  titlepage: 'Title page',
};

/** Commands that only start a page, said on a line of their own. */
export const PAGE_COMMANDS = new Set(['clearpage', 'newpage']);

/** Commands that change only how the words after them look or where they stand. */
const LAYOUT_COMMANDS = new Set(
  (
    'color tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge fontsize ' +
    'selectfont bfseries mdseries itshape slshape scshape upshape rmfamily sffamily ttfamily ' +
    'normalfont par noindent indent centering raggedright raggedleft columnbreak pagebreak ' +
    'newpage clearpage smallskip medskip bigskip vfill vspace hspace rule AddToShipoutPicture ' +
    'AddToShipoutPictureBG AddToShipoutPictureFG thispagestyle pagestyle'
  ).split(' '),
);

/** Marks written as a command: shown as themselves. */
const MARKS: Record<string, string> = {
  textbullet: '\u2022',
  ldots: '\u2026',
  dots: '\u2026',
  textellipsis: '\u2026',
  textendash: '\u2013',
  textemdash: '\u2014',
  copyright: '\u00a9',
  textregistered: '\u00ae',
  texttrademark: '\u2122',
  S: '\u00a7',
  LaTeX: 'LaTeX',
  TeX: 'TeX',
  textasciicircum: '^',
};

/** The mark a command stands for (`\textbullet{}` is a bullet), or null. */
export function markOf(raw: string): string | null {
  const name = /^\\([A-Za-z]+)\s*(?:\{\s*\})?$/.exec(raw.trim())?.[1];
  return (name && MARKS[name]) || null;
}

/** Whether a command is drawn small and faint: it says nothing the words do not. */
export function isLayoutCommand(raw: string): boolean {
  return LAYOUT_COMMANDS.has(/^\\([A-Za-z]+)/.exec(raw.trim())?.[1] ?? '');
}

/** What the line over (or under) an environment's blocks says. */
export function environmentLabel(envName: string, rawLatex: string, end: boolean): string {
  if (/^multicols\*?$/.test(envName)) {
    const count = /\}\s*\{\s*(\d+)\s*\}/.exec(rawLatex)?.[1];
    return end ? 'End of columns' : count ? `${count} columns` : 'Columns';
  }
  const name = LAYOUT_NAMES[envName] ?? envName[0]!.toUpperCase() + envName.slice(1);
  if (!end) return name;
  return envName in LAYOUT_NAMES
    ? `End of ${name[0]!.toLowerCase()}${name.slice(1)}`
    : `End ${name}`;
}

/** The target of an image among the words, or null for any other command. */
export function inlineImage(raw: string): { path: string; width?: string; height?: string } | null {
  if (!raw.startsWith('\\includegraphics')) return null;
  const image = findIncludeGraphics(raw)[0];
  if (!image) return null;
  const width = cssLength(image.options, 'width');
  const height = cssLength(image.options, 'height');
  return { path: image.path, ...(width ? { width } : {}), ...(height ? { height } : {}) };
}

/** A LaTeX length of an image as a CSS one: a share of the line, or a fixed size. */
function cssLength(options: string | undefined, key: 'width' | 'height'): string | undefined {
  const value = new RegExp(`(?:^|,)\\s*${key}\\s*=\\s*([^,]+)`).exec(options ?? '')?.[1]?.trim();
  if (!value) return undefined;
  const share = /^(\d*\.?\d*)\s*\\(?:line|column|text|paper)width$/.exec(value);
  if (share && key === 'width') {
    return `${Math.min(100, Math.round(Number(share[1] || 1) * 1000) / 10)}%`;
  }
  const fixed = /^(\d*\.?\d+)\s*(pt|bp|cm|mm|in|em|ex|pc)$/.exec(value);
  return fixed ? `${fixed[1]}${fixed[2] === 'bp' ? 'pt' : fixed[2]}` : undefined;
}

/** Commands that only leave room on the line. */
const GAP_RE = /^\\(?:hfill|hfil|quad|qquad|hspace\*?\s*\{[^{}]*\}|[,;:! ])$/;

export function isGap(raw: string): boolean {
  return GAP_RE.test(raw.trim());
}

/** Whether a paragraph is nothing but images side by side. */
function isImageRow(node: PMNode): boolean {
  let images = 0;
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child.isText ? child.text!.trim() === '' : isGap(String(child.attrs.raw ?? ''))) continue;
    if (child.attrs.raw === '~') continue;
    if (!inlineImage(String(child.attrs.raw ?? ''))) return false;
    images += 1;
  }
  return images > 1;
}

/** Centred text as centred, and images side by side in one row. */
export function layoutDecorations(doc: PMNode): Decoration[] {
  const decorations: Decoration[] = [];
  let centred = 0;
  doc.forEach((node, pos) => {
    if (node.attrs.envName === 'center' && node.attrs.blockKind === 'command') {
      centred = Math.max(0, centred + (node.attrs.latexCmd === 'begin' ? 1 : -1));
      return;
    }
    const classes: string[] = [];
    if (centred > 0 && node.isTextblock) classes.push('palimtex-centred');
    if (node.type.name === 'paragraph' && isImageRow(node)) classes.push('palimtex-image-row');
    if (classes.length > 0) {
      decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: classes.join(' ') }));
    }
  });
  return decorations;
}
