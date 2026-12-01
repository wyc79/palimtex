/** Zoom limits and helpers for PDF View (pure, so they can be unit-tested). */
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 4;
export const DEFAULT_ZOOM = 1.25;
const STEP = 0.15;
/** Room around a page (gaps and scrollbar) when fitting it into the viewport. */
const FIT_PADDING = 36;

export function clampZoom(scale: number): number {
  return Number(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale)).toFixed(2));
}

export function stepZoom(current: number, direction: 1 | -1): number {
  return clampZoom(current + direction * STEP);
}

/** Ctrl/Cmd+wheel and trackpad pinch (which arrives as a Ctrl+wheel event). */
export function wheelZoom(current: number, deltaY: number): number {
  return clampZoom(current * Math.exp(-deltaY * 0.002));
}

export function fitZoom(
  mode: 'width' | 'page',
  viewport: { width: number; height: number },
  pagePt: { width: number; height: number },
): number {
  const byWidth = (viewport.width - FIT_PADDING) / pagePt.width;
  if (mode === 'width') return clampZoom(byWidth);
  return clampZoom(Math.min(byWidth, (viewport.height - FIT_PADDING) / pagePt.height));
}

/**
 * New scroll position after zooming so the content under the anchor (the cursor, or
 * the viewport centre) stays where it is.
 */
export function zoomScrollTarget(input: {
  scrollLeft: number;
  scrollTop: number;
  anchorX: number;
  anchorY: number;
  oldScale: number;
  newScale: number;
}): { left: number; top: number } {
  const ratio = input.newScale / input.oldScale;
  return {
    left: Math.max(0, Math.round((input.scrollLeft + input.anchorX) * ratio - input.anchorX)),
    top: Math.max(0, Math.round((input.scrollTop + input.anchorY) * ratio - input.anchorY)),
  };
}
