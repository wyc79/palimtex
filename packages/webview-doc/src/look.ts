import { type ChosenColors, putColors, readColors } from '@palimtex/core/browser';

/**
 * Whether the host asks for the calm look, by a variable of its stylesheet (`--ptx-look: calm`,
 * the desktop app): a page then shows what matters at rest and the rest when asked for. VS Code
 * sets none, so its pages are as they were.
 */
export function hasCalmLook(doc: Document = document): boolean {
  const view = doc.defaultView;
  return (
    view?.getComputedStyle(doc.documentElement).getPropertyValue('--ptx-look').trim() === 'calm'
  );
}

/** The host tells an open page the colours of changes, comments and to-dos as they are now. */
export interface ColorsMessage {
  type: 'colors.set';
  colors: ChosenColors;
}

/** A page takes the colours the person chooses in Settings while it is open (KF D132). */
export function followColors(): void {
  window.addEventListener('message', (event: MessageEvent) => {
    const message = event.data as ColorsMessage | undefined;
    if (message?.type !== 'colors.set') return;
    putColors(document.documentElement.style, readColors(message.colors));
  });
}
