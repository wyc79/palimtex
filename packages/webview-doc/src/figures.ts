import type { SourceOp } from '@palimtex/core';
import { makeOp } from '@palimtex/core/browser';
import { extractBalancedCommandArg } from './preview.js';

export interface FigureSpec {
  imageRelPath: string;
  width?: string;
  placement?: string;
  caption: string;
  label?: string;
  starred?: boolean;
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
  const env = spec.starred ? 'figure*' : 'figure';
  const placement = (spec.placement ?? 't').trim() || 't';
  const width = (spec.width ?? '\\linewidth').trim() || '\\linewidth';
  const lines = [
    `\\begin{${env}}[${placement}]`,
    '\\centering',
    `\\includegraphics[width=${width}]{${spec.imageRelPath}}`,
  ];
  if (spec.caption.trim().length > 0) {
    lines.push(`\\caption{${spec.caption.trim()}}`);
  }
  if (spec.label && spec.label.trim().length > 0) {
    lines.push(`\\label{${spec.label.trim()}}`);
  }
  lines.push(`\\end{${spec.starred ? 'figure*' : 'figure'}}`);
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
 * Create a validated `replace` `SourceOp` updating an existing `figure` block,
 * or return `null` when none of the figure fields or resulting LaTeX actually changed.
 */
export function makeUpdateFigureOp(
  source: string,
  relPath: string,
  blockFrom: number,
  blockTo: number,
  spec: FigureSpec,
): SourceOp | null {
  const original = source.slice(blockFrom, blockTo);
  const envMatch = original.match(/\\begin\{(figure\*?)\}(?:\s*\[([^\]]*)\])?/);
  const isStarred = spec.starred ?? envMatch?.[1] === 'figure*';
  const origPlacement = (envMatch?.[2]?.trim() ?? 't') || 't';

  const gfxMatch = original.match(/\\includegraphics(?:\s*\[([^\]]*)\])?\s*\{([^}]+)\}/);
  const origWidth =
    (gfxMatch?.[1]?.match(/width\s*=\s*([^,\]]+)/)?.[1]?.trim() ?? '\\linewidth') || '\\linewidth';
  const origImage = gfxMatch?.[2]?.trim() ?? '';
  const origCaption = (extractBalancedCommandArg(original, 'caption') ?? '').trim();
  const origLabel = (extractBalancedCommandArg(original, 'label') ?? '').trim();

  const nextImage = spec.imageRelPath.trim();
  const nextWidth = (spec.width ?? '\\linewidth').trim() || '\\linewidth';
  const nextPlacement = (spec.placement ?? 't').trim() || 't';
  const nextCaption = spec.caption.trim();
  const nextLabel = (spec.label ?? '').trim();

  if (
    origImage === nextImage &&
    origWidth === nextWidth &&
    origPlacement === nextPlacement &&
    origCaption === nextCaption &&
    origLabel === nextLabel
  ) {
    return null;
  }

  const nextLatex = buildFigureLatex({
    imageRelPath: nextImage,
    width: nextWidth,
    placement: nextPlacement,
    caption: nextCaption,
    ...(nextLabel ? { label: nextLabel } : {}),
    starred: isStarred,
  });
  if (nextLatex === original) {
    return null;
  }

  return makeOp(source, relPath, blockFrom, blockTo, nextLatex, 'replace');
}
