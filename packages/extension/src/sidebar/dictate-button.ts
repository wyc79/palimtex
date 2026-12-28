/**
 * Dictate beside a box of the review side: the cursor goes back to the box, and the host starts
 * dictation there. In the desktop app the app's own page finds the button by its `data-action`
 * and shows on it that it listens.
 */
export function dictateButton(
  box: HTMLElement,
  dictate: () => void,
  calm = true,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.action = 'dictate';
  button.textContent = calm ? 'Dictate' : '🎙 Dictate';
  button.title = calm ? 'Say what you would write here' : 'Start OS dictation';
  button.addEventListener('click', () => {
    box.focus();
    dictate();
  });
  return button;
}
