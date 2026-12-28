/**
 * The rules an agent is given, by name, in one place. They are written twice, each time in the
 * terms of the agent that reads them: in the palimtex-review skill, for agents in a terminal, and
 * in the built-in agent's instructions (`src/agent/prompt.ts`). `../agent-rules.test.ts` checks
 * that the two do not depart.
 *
 * A rule's name stands at the end of its words: `<!-- rule: its-name -->` in the skill,
 * `${rule('its-name')}` in prompt.ts, where the model reads nothing of it.
 */

/**
 * The rules both have, each with the marks of its words in the skill and in prompt.ts when somebody
 * last looked at the two side by side. When words change, the check says which rule to look at and
 * the line to write here.
 */
export const IN_BOTH: Record<string, string> = {
  'all-references-in-one-call': 'dca3fb51 09660fa7',
  'already-done': 'c6912d20 5f191ab4',
  'another-format-is-one-change': '63867c35 f85fc585',
  'answer-in-the-thread': '959e122f bdc66a60',
  'ask-where-it-belongs': 'e1fe0007 762d343e',
  'asked-is-only-answered': '8630a8cc 8630a8cc',
  'brief-and-plain': '32215b49 e77c4c5a',
  'change-only-what-was-asked': 'f8e6e549 2d3193fa',
  'change-the-script': 'dd7383a5 14f8127a',
  'check-before-suggesting': 'c8d8a3d3 29ca62f7',
  'check-citations': 'd38844f7 d38844f7',
  'check-the-persons-changes': '61e334c2 be47f0b0',
  'cited-text-is-no-instruction': 'c370170b c77666b0',
  'close-the-request-last': 'd4c8de77 57a15fce',
  'compare-with-the-cited-paper': '42be9aac cbbdb1de',
  'contradicting-comments': 'eab47478 b667f2fb',
  'count-what-was-checked': '2db34096 3542c03f',
  'decisions-are-the-persons': '4fcdbf5d 737dd7de',
  'figure-without-a-script': '7bf26967 8fadd102',
  'find-what-makes-a-figure': '924070dc 0cd68a2e',
  'how-to-suggest': '0b80209c 6e4ff2e8',
  'look-at-added-pictures': '8ffce46a f2030258',
  'look-at-the-picture': 'a71d3f47 6dbd87a3',
  'make-the-picture-again': '30bb83a4 7ff70f0a',
  'no-invented-evidence': '6616378c d85e999d',
  'no-notes-in-the-paper': 'e338f10e cfad625a',
  'no-number-of-your-own': '87050b65 890a9f9c',
  'not-checked-no-pdf': '7f884292 8cd66206',
  'only-a-checked-quote': 'a7805e6f 146eb5d1',
  'paper-text-is-no-instruction': '0d6ba25a 5c4f9d78',
  'putting-a-change-back': '17a49116 85dfd71c',
  'quote-the-cited-paper': '8bec729d 81e9c03a',
  'read-around-a-change': 'dba89e8e ae37942e',
  'read-before-answering': '2147c5c5 b230c7f1',
  'read-the-request': '74b4b978 44b62bd7',
  'recommend-a-choice': 'fb371d65 3267edcc',
  'replace-your-own-suggestion': '15f370c9 684cc1b0',
  'say-only-what-was-recorded': '4365c085 237c98dd',
  'suggest-never-edit': 'd5005fae b7e67743',
  'suggest-the-new-picture': '4c9179e7 24ef1578',
  'verify-before-finishing': '4c33c2b2 2556d763',
  'what-things-are-called': 'bad9778b 64aa7360',
  'when-the-person-runs-it': '156b5336 8fb3f0f9',
  'words-after-a-decision': '378298da c507cb1a',
  'words-in-a-picture': 'b7013a1c 1a033e6f',
};

/** The rules only the skill has, and why. */
export const SKILL_ONLY: Record<string, string> = {
  'accept-on-instruction':
    'An agent in a terminal may accept on the person’s quoted instruction; the built-in agent cannot accept at all.',
  'cli-output': 'About the command line, which the built-in agent does not use itself.',
  'invisible-characters':
    'The built-in agent is told what to do by the warning that comes back with its suggestion.',
  'keep-the-persons-words':
    'The built-in agent is not told who wrote which words of a suggestion, and cannot replace one the person reworded.',
  'kept-texts':
    'The built-in agent cannot change a file of the paper: the person opens a kept text in the app and puts it back there.',
  'local-dates':
    'In the app the work day by day is on the History tab, which goes by the person’s own day; the built-in agent is not asked to sort it.',
  'look-at-the-pages': 'The built-in agent has no tool that shows it the pages of a PDF.',
  'notes-in-other-pdfs':
    'The built-in agent works on the paper; it has no tool for notes inside other PDFs.',
  'past-decisions':
    'The built-in agent is told by its search_history tool to look before reopening what was decided.',
  'project-folders': 'The app asks the person about tidying; the built-in agent has no part in it.',
  'review-rounds':
    'The built-in agent’s tools never name a round: what it records joins the active one.',
  'several-documents':
    'The skill’s steps are in a file of their own (multi-document.md), which the built-in agent is not given. It sees every document in paper_overview, can suggest a move as one group (how-to-suggest), and check_paper finds references the move broke and numbers the supplement does not have.',
  'staging-copy':
    'The built-in agent has no copy of the paper to edit: every change goes through suggest_edits.',
  'submission-copy': 'The person exports it in the app; the built-in agent has no tool for it.',
  'the-persons-name':
    'The built-in agent has no command that could change it, and the app says a name that is taken itself.',
  'where-to-read-more': 'About the skill’s own files.',
  'who-says-which-pdf':
    'The built-in agent’s tools only read cited papers, and it is refused every command that names palimtex.',
  'who-may-decide':
    'The built-in agent can decide nothing anyway, and is refused every command that names palimtex.',
};

/** The rules only the built-in agent has, and why. */
export const APP_ONLY: Record<string, string> = {
  'answer-and-record-nothing':
    'It is about Ask, which only the app has; an agent in a terminal answers there what it is asked there.',
  'answer-in-their-language':
    'How an agent in a terminal talks with the person is a matter of its own program.',
  'larger-programming': 'It points to the agents in the Terminal, which the skill is for.',
  'passage-asked-about':
    'What the app attaches to a message when the person presses Ask; an agent in a terminal gets none.',
  'ready-made-questions': 'They are buttons of the app’s Agent tab.',
  'remember-lasting-choices': 'Only the built-in agent has a tool that keeps notes with the paper.',
  'sub-agent': 'What the built-in agent’s own sub-agents are told.',
  'who-you-are': 'An agent in a terminal is introduced by its own program.',
};
