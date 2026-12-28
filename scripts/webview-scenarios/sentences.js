/** Sentences with commands in them, as a person who knows LaTeX types them (KF D167). */
export const SENTENCES = [
  ' We use \\LaTeX to write, and that is all.',
  ' Hot \\footnote and more words follow.',
  ' As \\cite{amber2020kettle} says it.',
  ' Hot\\footnote{Twice as hot.} and on.',
  ' Hot \\textbf{red cup} and on.',
  " Four\\,kg, a line\\\\ and caf\\'e.",
  ' One \\ldots\\ two \\foo\\bar, then \\TeX.',
  ' It costs \\$5, or 5\\% of it.',
  ' So $\\alpha$ is small, at 2\\,m.',
  ' Hot \\underline{red cup} and on.',
];
/** Which of them, how long a person takes for a key, and how late the host answers, one by one. */
export const AT_SPEEDS = [
  [[0], 120, 80],
  [[1, 2, 4, 7, 9], 60, 5],
  [[3, 5, 6, 8], 30, 100],
];
/** The same in Suggesting, where each is stored and accepted: once each. */
export const SUGGESTED_AT_SPEEDS = [
  [[0], 120, 80],
  [[1, 3, 5, 9], 60, 100],
  [[2, 4, 6, 7, 8], 30, 250],
];
/** The menu of commands is closed, and no letter waits in it. */
export const isMenuClosed = (when) => {
  const { display } = getComputedStyle(document.querySelector('.palimtex-cmd-menu'));
  const waits = document.querySelector('.palimtex-cmd-preedit')?.textContent;
  window.check(display === 'none' && waits === undefined, `${when}: the menu has ${waits}`);
};
