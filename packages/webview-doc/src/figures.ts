import type { SourceOp } from '@palimtex/core';
import { makeOp } from '@palimtex/core/browser';

export interface FigureSpec {
  imageRelPath: string;
  width?: string;
  placement?: string;
  caption: string;
  label?: string;
}

const STRIP_IMAGE_EXT_RE = /\.(png|jpe?g|pdf|eps)$/i;

/**
 * Normalize a project-relative asset path (e.g. `figures/ablation.png`) for `\includegraphics{...}`
 * given declared `\graphicspath` directories.
 */
export function normalizeFigureIncludePath(
  targetRelPath: string,
  graphicsPaths: string[] = [],
): string {
  let clean = targetRelPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  for (const rawGp of graphicsPaths) {
    const gp = rawGp.replace(/\\/g, '/').replace(/^\.\//, '');
    const withSlash = gp.endsWith('/') ? gp : `${gp}/`;
    if (clean.startsWith(withSlash)) {
      clean = clean.slice(withSlash.length);
      break;
    }
  }
  return clean.replace(STRIP_IMAGE_EXT_RE, '');
}

/**
 * Build a clean LaTeX `figure` environment string from a `FigureSpec`.
 */
export function buildFigureLatex(spec: FigureSpec): string {
  const placement = (spec.placement ?? 't').trim() || 't';
  const width = (spec.width ?? '\\linewidth').trim() || '\\linewidth';
  const lines = [
    `\\begin{figure}[${placement}]`,
    '\\centering',
    `\\includegraphics[width=${width}]{${spec.imageRelPath}}`,
  ];
  if (spec.caption.trim().length > 0) {
    lines.push(`\\caption{${spec.caption.trim()}}`);
  }
  if (spec.label && spec.label.trim().length > 0) {
    lines.push(`\\label{${spec.label.trim()}}`);
  }
  lines.push('\\end{figure}');
  return lines.join('\n');
}

/**
 * Create a validated `figure_insert` `SourceOp` with clean paragraph spacing.
 */
export function makeInsertFigureOp(
  source: string,
  relPath: string,
  insertOffset: number,
  spec: FigureSpec,
): SourceOp {
  const pos = Math.max(0, Math.min(insertOffset, source.length));
  const fig = buildFigureLatex(spec);
  const before = source.slice(0, pos);
  const after = source.slice(pos);

  const prefix =
    before.length === 0 ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const suffix =
    after.length === 0
      ? '\n'
      : after.startsWith('\n\n')
        ? ''
        : after.startsWith('\n')
          ? '\n'
          : '\n\n';

  return makeOp(source, relPath, pos, pos, `${prefix}${fig}${suffix}`, 'figure_insert');
}

/**
 * Create a validated `replace` `SourceOp` updating an existing `figure` block.
 */
export function makeUpdateFigureOp(
  source: string,
  relPath: string,
  blockFrom: number,
  blockTo: number,
  spec: FigureSpec,
): SourceOp {
  return makeOp(source, relPath, blockFrom, blockTo, buildFigureLatex(spec), 'replace');
}
