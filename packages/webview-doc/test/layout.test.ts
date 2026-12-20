import { describe, expect, it } from 'vitest';
import {
  environmentLabel,
  inlineImage,
  isGap,
  isLayoutCommand,
  layoutDecorations,
  markOf,
  projectLatexToDoc,
} from '@palimtex/webview-doc';

describe('how the Document View shows what LaTeX only lays out (KF-D72)', () => {
  it('an image is as wide as its LaTeX says', () => {
    const width = (options: string) => inlineImage(`\\includegraphics[${options}]{cup}`)?.width;
    expect(width('width=\\linewidth')).toBe('100%');
    expect(width('width=0.24\\columnwidth')).toBe('24%');
    expect(width('height=2cm, width = .5\\textwidth')).toBe('50%');
    expect(width('width=1.4\\textwidth')).toBe('100%');
    expect(width('width=3.5cm')).toBe('3.5cm');
    expect(width('width=200bp')).toBe('200pt');
    expect(width('maxwidth=2cm')).toBeUndefined();
    expect(width('width=\\dimexpr\\linewidth-1em')).toBeUndefined();
    expect(inlineImage('\\includegraphics{ref/cup}')).toEqual({ path: 'ref/cup' });
    expect(inlineImage('\\includegraphics*[height=2cm]{cup}')).toEqual({
      path: 'cup',
      height: '2cm',
    });
    expect(inlineImage('\\includegraphicsx{cup}')).toBeNull();
    expect(inlineImage('\\textbf{cup}')).toBeNull();
  });

  it('layout environments have plain names', () => {
    expect(environmentLabel('multicols', '\\begin{multicols}{3}', false)).toBe('3 columns');
    expect(environmentLabel('multicols*', '\\end{multicols*}', true)).toBe('End of columns');
    expect(environmentLabel('titlepage', '\\begin{titlepage}', false)).toBe('Title page');
    expect(environmentLabel('landscape', '\\end{landscape}', true)).toBe('End of landscape page');
    // The others as before.
    expect(environmentLabel('abstract', '\\begin{abstract}', false)).toBe('Abstract');
    expect(environmentLabel('abstract', '\\end{abstract}', true)).toBe('End Abstract');
  });

  it('commands that say nothing to a reader are told from those that do', () => {
    for (const raw of ['\\footnotesize', '\\color{muted}', '\\vspace*{2cm}', '\\fontsize{9}{11}']) {
      expect([raw, isLayoutCommand(raw)]).toEqual([raw, true]);
    }
    for (const raw of ['\\drawnby', '\\textcolor{red}{Stop}', '\\footnote{Why.}', '\\smallcup']) {
      expect([raw, isLayoutCommand(raw)]).toEqual([raw, false]);
    }
    expect(['\\hfill', '\\hspace{1em}', '\\,'].map(isGap)).toEqual([true, true, true]);
    expect(markOf('\\textbullet{}')).toBe('\u2022');
    expect(markOf('\\textbullet{x}')).toBeNull();
  });

  it('only paragraphs of nothing but images are rows, only centred ones are centred', () => {
    const classes = (source: string) =>
      layoutDecorations(projectLatexToDoc(source).doc).map(
        (d) => (d as unknown as { type: { attrs: { class: string } } }).type.attrs.class,
      );
    const image = '\\includegraphics{cup}';
    expect(classes(`${image}\\hfill\n${image}~${image}\n`)).toEqual(['palimtex-image-row']);
    expect(classes(`${image}\n`)).toEqual([]);
    expect(classes(`${image} beside words ${image}\n`)).toEqual([]);
    expect(classes(`\\begin{center}\n${image}\n\nWords.\n\\end{center}\n\nMore words.\n`)).toEqual([
      'palimtex-centred',
      'palimtex-centred',
    ]);
  });
});
