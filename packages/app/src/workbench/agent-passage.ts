/**
 * A passage the person asks about (Ask on a selection): its words and where they are, in the
 * message box while the question is written, with the questions there are to pick, and over the
 * question in the conversation once it is sent.
 */
import { PASSAGE_LIMIT, PASSAGE_QUESTIONS, type AgentPassage } from '../shared/agent.js';
import { h } from './dom.js';

/** Where the words are: `Page 3  ·  sections/methods.tex, line 12`. */
export function passagePlace({ file, line, page }: AgentPassage): string {
  return [
    page === undefined ? undefined : `Page ${page}`,
    file && (line === undefined ? file : `${file}, line ${line}`),
  ]
    .filter(Boolean)
    .join('  ·  ');
}

/** What is not as the person might take it to be. */
export function passageNotes({ asOnPage, shown, cut, unsaved }: AgentPassage): string[] {
  return [
    ...(asOnPage ? ['As on the PDF page; the file’s text can differ.'] : []),
    ...(shown ? ['A suggestion among these words is not accepted yet.'] : []),
    ...(cut
      ? [
          `Too long to attach whole: the first ${PASSAGE_LIMIT.toLocaleString('en-US')} characters are.`,
        ]
      : []),
    ...(unsaved ? ['The file has changes that are not saved.'] : []),
  ];
}

/** The passage as a small block; with `remove`, a button that takes it off the message. */
export function passageBlock(passage: AgentPassage, remove?: () => void): HTMLElement {
  const place = passagePlace(passage);
  return h(
    'div',
    { class: 'agent-passage' },
    h(
      'div',
      { class: 'agent-passage-head' },
      h('span', { class: 'agent-passage-section' }, passage.section ?? 'From the paper'),
      remove
        ? h(
            'button',
            {
              class: 'button quiet small',
              type: 'button',
              title: 'Do not ask about these words',
              onclick: remove,
            },
            'Remove',
          )
        : null,
    ),
    h('div', { class: 'agent-passage-words' }, passage.words),
    ...[place, ...passageNotes(passage)]
      .filter(Boolean)
      .map((line) => h('div', { class: 'agent-passage-line' }, line)),
  );
}

/** The questions to pick from: each is asked as it is pressed. */
export function passageQuestions(ask: (question: string) => void): HTMLElement {
  return h(
    'div',
    { class: 'agent-passage-questions' },
    PASSAGE_QUESTIONS.map((question) =>
      h(
        'button',
        { class: 'button small', type: 'button', onclick: () => ask(question) },
        question,
      ),
    ),
  );
}
