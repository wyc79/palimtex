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

function modelRow(model: SettingsSpeechModel, chosen: string, send: Send): HTMLElement {
  const { id, name, state } = model;
  const group = 'ptx-speech-model';
  const choice = el('input', { type: 'radio', name: group, value: id, checked: id === chosen });
  choice.addEventListener('change', () => {
    // Shown as chosen once it is: one that is not downloaded is asked about first.
    for (const one of document.querySelectorAll<HTMLInputElement>(`[name="${group}"]`))
      one.checked = one.value === chosen;
    send({ type: 'settings.speechModel', do: 'choose', id });
  });
  const button = (textContent: string, what: 'download' | 'cancel' | 'delete') => {
    const node = el('button', { type: 'button', textContent });
    node.setAttribute('aria-label', `${textContent} ${name}`);
    node.dataset.action = `speech-${what}`;
    node.addEventListener('click', () => send({ type: 'settings.speechModel', do: what, id }));
    return node;
  };
  const row = el(
    'div',
    { className: 'ptx-speech-model' },
    el('label', { className: 'ptx-toggle' }, choice, el('strong', { textContent: name })),
    hint(`${model.goodFor} ${model.licence}.`),
    el(
      'div',
      { className: 'ptx-row' },
      el('span', { className: 'ptx-stats', textContent: stateWords(model) }),
      ...(state === 'downloading'
        ? [el('progress', { max: 100, value: model.percent }), button('Cancel', 'cancel')]
        : []),
      ...(state === 'none' || state === 'part' ? [button('Download', 'download')] : []),
      ...(state === 'here' || state === 'part' ? [button('Delete', 'delete')] : []),
    ),
    ...(model.problem ? [el('div', { className: 'ptx-error', textContent: model.problem })] : []),
  );
  row.dataset.speechModel = id;
  return row;
}

function modelsPart(dictation: SettingsDictation, send: Send): HTMLElement {
  const { models, model, folder, room, showLabel } = dictation;
  const show = el('button', { type: 'button', textContent: showLabel });
  show.addEventListener('click', () => send({ type: 'settings.speechFolder' }));
  return el(
    'div',
    { id: 'ptx-speech-models' },
    el('h3', { textContent: 'Speech Model' }),
    hint('The one Dictate uses. Each is downloaded when you say so, and only then.'),
    ...models.map((one) => modelRow(one, model, send)),
    el(
      'div',
      { className: 'ptx-row' },
      el(
        'span',
        { className: 'ptx-stats' },
        'Kept in ',
        el('code', { textContent: folder }),
        `, ${room} together`,
      ),
      show,
    ),
  );
}

export function dictationSection(dictation: SettingsDictation, send: Send): HTMLElement {
  const { use, language, languages, putsRight, words } = dictation;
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
  const spoken = el(
    'select',
    {},
    el('option', { value: 'auto', textContent: 'Automatic' }),
    ...languages.map(({ id, name }) => el('option', { value: id, textContent: name })),
  );
  spoken.value = languages.some(({ id }) => id === language) ? language : 'auto';
  spoken.addEventListener('change', () => change({ language: spoken.value }));
  const right = el('input', { type: 'checkbox', checked: putsRight });
  right.addEventListener('change', () => change({ putsRight: right.checked }));
  const own = el('textarea', { rows: 4, value: words.join('\n') });
  own.id = 'ptx-own-words';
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
        'A word that comes close to a name or term of your paper, or to one of your own below, is written as that one. Ordinary words stay as they are.',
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

/** Show it again as it is now, without taking away what is being typed or pressed in it. */
export function redrawDictation(dictation: SettingsDictation, send: Send): void {
  const active = document.activeElement as HTMLElement | null;
  const row = active?.closest<HTMLElement>('[data-speech-model]')?.dataset.speechModel;
  if (active?.id === 'ptx-own-words')
    document.getElementById('ptx-speech-models')?.replaceWith(modelsPart(dictation, send));
  else document.getElementById('ptx-dictation')?.replaceWith(dictationSection(dictation, send));
  if (row)
    document
      .querySelector<HTMLElement>(`[data-speech-model="${CSS.escape(row)}"] button`)
      ?.focus({ preventScroll: true });
}
