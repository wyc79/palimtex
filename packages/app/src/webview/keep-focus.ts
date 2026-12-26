/**
 * A view's page moves the focus within itself only while it has it (KF D133). The extension's
 * pages give a half-typed box the cursor again whenever they are drawn anew. Behind the Source
 * the person is typing in, that took the window's focus: the next letters went into the comment
 * box. What asked for the focus meanwhile has it when the person comes back to the view.
 *
 * A click in the page counts as being there: some of its own handlers give the focus before the
 * window has moved it.
 */
export function keepFocusWithin(page: Window & typeof globalThis): void {
  const { focus } = page.HTMLElement.prototype;
  let waiting: { element: HTMLElement; options?: FocusOptions } | undefined;
  let clickedAt = 0;
  const isHere = () => page.document.hasFocus() || Date.now() - clickedAt < 1000;
  page.HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
    if (isHere()) focus.call(this, options);
    else waiting = { element: this, options };
  };
  page.addEventListener('mousedown', () => (clickedAt = Date.now()), true);
  page.addEventListener('blur', () => (clickedAt = 0));
  page.addEventListener('focus', () => {
    const back = waiting;
    waiting = undefined;
    if (back?.element.isConnected) focus.call(back.element, back.options);
  });
}
