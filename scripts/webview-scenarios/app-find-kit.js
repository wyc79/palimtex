/** What a person does with ⌘F and what they see, the same in every part of the window. */
const { check, press, pressKey, typeWords, wait } = window;

const box = () => document.querySelector('.find-bar');
const field = () => box()?.querySelector('input');
window.findBox = () => ({
  open: box() !== null,
  over: box()?.closest('.part')?.dataset.part,
  words: field()?.value,
  says: box()?.querySelector('.find-status').textContent,
  hasCursor: box() !== null && document.activeElement === field(),
});
/** The words marked in a page, the one shown apart. */
window.marked = (page = window) => {
  const words = (name) => {
    const ranges = [...(page.CSS.highlights.get(name) ?? [])];
    return ranges.map((r) => r.startContainer.data.slice(r.startOffset, r.endOffset));
  };
  return { all: words('found'), now: words('found-now').join('') };
};
window.keysAre = () => document.querySelector('.workbench').dataset.keys;
window.until = async (is, what) => {
  for (let i = 0; i < 60; i += 1) {
    if (is()) return;
    await wait(50);
  }
  throw new Error(`${what}: ${JSON.stringify(window.findBox())}`);
};
const says = (words) =>
  window.until(() => window.findBox().says === words, `should say "${words}"`);

/** Escape, and the moment a view's page takes to have the cursor again. */
window.escape = async () => {
  await pressKey('Escape');
  await window.until(() => !window.findBox().open, 'Escape leaves it open');
  await wait(100);
};

/**
 * Click, ⌘F, type, Enter and back, ⌘G, Escape. `over`: the part the box is in; `count`: how many
 * places there are; `now`: what is marked as the one shown; `hasKeys`: the cursor is back.
 */
window.findsIn = async ({ click, over, words, count, first = 1, now, hasKeys }) => {
  await click();
  await press('f', { mod: true });
  await window.until(() => window.findBox().hasCursor, 'the cursor is not in the box');
  check(window.findBox().over === over, `the box is over ${window.findBox().over}, not ${over}`);
  await pressKey('a', { mod: true });
  await typeWords(words);
  await says(`${first} of ${count}`);
  if (now) check(now() === words, `shown: ${now()}`);
  await pressKey('Enter');
  await says(`${(first % count) + 1} of ${count}`);
  await pressKey('Enter', { shift: true });
  await says(`${first} of ${count}`);
  await press('g', { mod: true });
  await says(`${(first % count) + 1} of ${count}`);
  await press('g', { mod: true, shift: true });
  await says(`${first} of ${count}`);
  if (now) check(now() === words, `shown after going round: ${now()}`);
  check(window.findBox().hasCursor, 'the cursor left the box');
  await window.escape();
  const left = [window, ...[...document.querySelectorAll('iframe')].map((f) => f.contentWindow)];
  check(!left.some((page) => window.marked(page).now), 'marks are left');
  check(hasKeys(), `the keys are not back: ${document.activeElement?.outerHTML.slice(0, 90)}`);
};
