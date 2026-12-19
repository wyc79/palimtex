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
