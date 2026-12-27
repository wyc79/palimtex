/** The Settings page's Dictation section, as drawn; what it does is in ./dictation.ts. */
import { el } from './dom.js';
import type {
  SettingsDictation,
  SettingsDictationMessage,
  SettingsSpeechModel,
} from './protocol.js';

type Send = (msg: SettingsDictationMessage) => void;

const hint = (textContent: string) => el('p', { className: 'ptx-hint', textContent });

/** What there is of a model on this computer, in words. */
function stateWords({ state, size, onDisk, percent }: SettingsSpeechModel): string {
  switch (state) {
    case 'here':
      return `Downloaded, takes ${onDisk} on the disk`;
    case 'downloading':
      return `Downloading: ${percent} % (${onDisk} of ${size})`;
    case 'part':
      return `Not all downloaded: ${onDisk} of ${size}`;
    default:
      return `Not downloaded, ${size}`;
  }
}

/**
 * The section as it stands on the page. A download tells how far it is several times a second:
 * what stands there is changed then, never drawn anew, or a press would find another button when
 * it is let go, and an open list would close.
 */
let shown: SettingsDictation | undefined;

function modelRow(model: SettingsSpeechModel, send: Send): HTMLElement {
  const { id, name } = model;
  const group = 'ptx-speech-model';
  const checked = id === shown?.model;
  const choice = el('input', { type: 'radio', name: group, value: id, checked });
  choice.addEventListener('change', () => {
    // Shown as chosen once it is: one that is not downloaded is asked about first.
    showChosen();
    send({ type: 'settings.speechModel', do: 'choose', id });
  });
  const row = el(
    'div',
    { className: 'ptx-speech-model' },
    el('label', { className: 'ptx-toggle' }, choice, el('strong', { textContent: name })),
    hint(`${model.goodFor} ${model.licence}.`),
    stateRow(model, send),
    el('div', { className: 'ptx-error', textContent: model.problem ?? '', hidden: !model.problem }),
  );
  row.dataset.speechModel = id;
  return row;
}

/** What there is of it, and what can be done with that. */
function stateRow(model: SettingsSpeechModel, send: Send): HTMLElement {
  const { id, name, state } = model;
  const button = (textContent: string, what: 'download' | 'cancel' | 'delete') => {
    const node = el('button', { type: 'button', textContent });
    node.setAttribute('aria-label', `${textContent} ${name}`);
    node.dataset.action = `speech-${what}`;
    node.addEventListener('click', () => send({ type: 'settings.speechModel', do: what, id }));
    return node;
  };
  const row = el(
    'div',
    { className: 'ptx-row' },
    el('span', { className: 'ptx-stats', textContent: stateWords(model) }),
    ...(state === 'downloading'
      ? [el('progress', { max: 100, value: model.percent }), button('Cancel', 'cancel')]
      : []),
    ...(state === 'none' || state === 'part' ? [button('Download', 'download')] : []),
    ...(state === 'here' || state === 'part' ? [button('Delete', 'delete')] : []),
  );
  row.dataset.state = state;
  return row;
}

function showChosen(): void {
  for (const one of document.querySelectorAll<HTMLInputElement>('[name="ptx-speech-model"]'))
    one.checked = one.value === shown?.model;
}

const roomWords = ({ room }: SettingsDictation) => `, ${room} together`;

function modelsPart(dictation: SettingsDictation, send: Send): HTMLElement {
  const { models, folder, showLabel } = dictation;
  const show = el('button', { type: 'button', textContent: showLabel });
  show.addEventListener('click', () => send({ type: 'settings.speechFolder' }));
  return el(
    'div',
    { id: 'ptx-speech-models' },
    el('h3', { textContent: 'Speech Model' }),
    hint('The one Dictate uses. Each is downloaded when you say so, and only then.'),
    ...models.map((one) => modelRow(one, send)),
    el(
      'div',
      { className: 'ptx-row' },
      el(
        'span',
        { className: 'ptx-stats' },
        'Kept in ',
        el('code', { textContent: folder }),
        el('span', { id: 'ptx-speech-room', textContent: roomWords(dictation) }),
      ),
      show,
    ),
  );
}

function showLanguages(list: HTMLSelectElement, { language, languages }: SettingsDictation): void {
  list.replaceChildren(
    el('option', { value: 'auto', textContent: 'Automatic' }),
    ...languages.map(({ id, name }) => el('option', { value: id, textContent: name })),
  );
  list.value = languages.some(({ id }) => id === language) ? language : 'auto';
}

export function dictationSection(dictation: SettingsDictation, send: Send): HTMLElement {
  shown = dictation;
  const { use, putsRight, words } = dictation;
  const change = (now: Partial<SettingsDictation>) =>
    send({ type: 'settings.dictation', change: now });
  const way = (value: SettingsDictation['use'], label: string) => {
    const radio = el('input', { type: 'radio', name: 'ptx-dictation', checked: use === value });
    radio.dataset.use = value;
    radio.addEventListener('change', () => change({ use: value }));
    return el(
      'div',
      { className: 'ptx-field' },
      el('label', { className: 'ptx-toggle' }, radio, label),
    );
  };
  const spoken = el('select', { id: 'ptx-spoken' });
  showLanguages(spoken, dictation);
  spoken.addEventListener('change', () => change({ language: spoken.value }));
  const right = el('input', { type: 'checkbox', id: 'ptx-puts-right', checked: putsRight });
  right.addEventListener('change', () => change({ putsRight: right.checked }));
  const own = el('textarea', { rows: 4, id: 'ptx-own-words', value: words.join('\n') });
  own.addEventListener('change', () => change({ words: own.value.split('\n') }));
  return el(
    'section',
    { id: 'ptx-dictation' },
    el('h2', {}, 'Dictation', el('span', { className: 'ptx-badge', textContent: 'Experimental' })),
    hint(
      'Experimental: PalimTeX’s own dictation may get words wrong, and it may change. The same for every paper you open.',
    ),
    way('system', 'The system’s dictation'),
    way('own', 'PalimTeX’s own, on this computer (experimental)'),
    hint(
      'A speech model that runs here; nothing you say leaves the computer. Press Dictate and speak, then press it again, or Escape: what you said is written at the cursor.',
    ),
    modelsPart(dictation, send),
    el('h3', { textContent: 'What You Say' }),
    el(
      'div',
      { className: 'ptx-field' },
      el('label', {}, 'Language ', spoken),
      hint('Choose one if short sentences come out in the wrong language.'),
    ),
    el(
      'div',
      { className: 'ptx-field' },
      el('label', { className: 'ptx-toggle' }, right, 'Put the paper’s words right'),
      hint(
        'A word that comes close to a term of your paper, or to a word of your own below, is written as that one. Undo right after dictating brings back what was heard. Ordinary words stay as they are, and so do names of people: one letter more or less can be somebody else.',
      ),
    ),
    el(
      'div',
      { className: 'ptx-field' },
      el('label', {}, 'Words of your own, one a line', own),
      hint('Names and terms you say often. They go first.'),
    ),
  );
}

/**
 * Show what is different now, in place. What the person just changed stays as they have it: a
 * message about a download, sent before their change was kept, still has the old choice.
 */
export function redrawDictation(now: SettingsDictation, send: Send): void {
  const section = document.getElementById('ptx-dictation');
  const before = shown;
  if (!section || !before) return;
  shown = now;
  const at = <T extends HTMLElement>(selector: string) => section.querySelector<T>(selector)!;
  const isNew = (key: 'use' | 'model' | 'putsRight' | 'language') => now[key] !== before[key];

  if (isNew('use')) at<HTMLInputElement>(`[data-use="${now.use}"]`).checked = true;
  if (isNew('model')) showChosen();
  if (isNew('putsRight')) at<HTMLInputElement>('#ptx-puts-right').checked = now.putsRight;
  // Another model writes other languages.
  if (isNew('model') || isNew('language')) showLanguages(at('#ptx-spoken'), now);
  const own = at<HTMLTextAreaElement>('#ptx-own-words');
  if (now.words.join('\n') !== before.words.join('\n') && document.activeElement !== own)
    own.value = now.words.join('\n');
  at('#ptx-speech-room').textContent = roomWords(now);

  for (const model of now.models) {
    const row = at(`[data-speech-model="${CSS.escape(model.id)}"]`);
    const state = row.querySelector<HTMLElement>('.ptx-row')!;
    if (state.dataset.state === model.state) {
      state.querySelector('.ptx-stats')!.textContent = stateWords(model);
      const bar = state.querySelector('progress');
      if (bar) bar.value = model.percent;
    } else {
      const hadKeys = state.contains(document.activeElement);
      const next = stateRow(model, send);
      state.replaceWith(next);
      if (hadKeys) next.querySelector('button')?.focus({ preventScroll: true });
    }
    const problem = row.querySelector<HTMLElement>('.ptx-error')!;
    problem.textContent = model.problem ?? '';
    problem.hidden = !model.problem;
  }
}
