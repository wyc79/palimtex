import type { Anchor } from './index.js';

/** Where an anchor points in the source: file, offsets and quoted text. */
export interface AnchorSpan {
  relPath?: string;
  from?: number;
  to?: number;
  quote?: string;
}

/**
 * Where an anchor points now (`current`), else where it pointed when it was made (`historical`),
 * field by field. Browser-safe: the webviews use it too.
 */
export function anchorSpan(anchor: Pick<Anchor, 'current' | 'historical'>): AnchorSpan {
  const { current, historical } = anchor;
  return {
    relPath: current.relPath ?? historical.relPath,
    from: current.from ?? historical.from,
    to: current.to ?? historical.to,
    quote: current.quote ?? historical.quote,
  };
}
