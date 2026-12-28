/**
 * Dictation of PalimTeX's own (0.2, experimental): the models there are, the person's choice, and
 * what the parts of the app tell each other about them. Without a choice, Dictate starts the
 * system's dictation, as it always did.
 */

export type SpeechModelId = 'sensevoice-small' | 'cohere-transcribe-2-nano' | 'qwen3-asr-0.6b';

export interface SpeechModel {
  id: SpeechModelId;
  name: string;
  /** What it is good for, in one line. */
  goodFor: string;
  /** The one file it is, at a fixed revision: `url` never gives another file later. */
  file: string;
  url: string;
  bytes: number;
  sha256: string;
  /** Where it comes from, for the question before a download. */
  source: string;
  licence: string;
  /** What can be chosen; every model also finds the language itself. */
  languages: readonly SpeechLanguage[];
  /** It is given the paper's words before the sound. */
  takesWords?: true;
}

/** The languages a person can name, in the order they are listed. */
export const SPEECH_LANGUAGES = {
  en: 'English',
  zh: 'Chinese',
  yue: 'Cantonese',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  it: 'Italian',
  pt: 'Portuguese',
  nl: 'Dutch',
  pl: 'Polish',
  el: 'Greek',
  vi: 'Vietnamese',
  ar: 'Arabic',
} as const;
export type SpeechLanguage = keyof typeof SPEECH_LANGUAGES;

const from = (repository: string, revision: string, file: string) => ({
  file,
  url: `https://huggingface.co/handy-computer/${repository}/resolve/${revision}/${file}`,
  source: `huggingface.co/handy-computer/${repository}`,
});

export const SPEECH_MODELS: readonly SpeechModel[] = [
  {
    id: 'sensevoice-small',
    name: 'SenseVoice Small',
    goodFor: 'The smallest and fastest. Chinese, Cantonese, English, Japanese and Korean.',
    ...from(
      'SenseVoiceSmall-gguf',
      'ff8f085a8fa2e5ccae0e849ef19ebc6dc18e608b',
      'SenseVoiceSmall-Q8_0.gguf',
    ),
    bytes: 252_684_608,
    sha256: '6c759ee4c9748c9b3f7a5a60ca74f0f7e685fb9d45d1378fce7cfd62f59adf29',
    licence: 'FunASR Model License 1.1, by Alibaba Group',
    languages: ['en', 'zh', 'yue', 'ja', 'ko'],
  },
  {
    id: 'cohere-transcribe-2-nano',
    name: 'Cohere Transcribe 2 Nano',
    goodFor:
      'Better with names, terms and Chinese mixed with English, and leaves out “um”. 14 languages.',
    ...from(
      'cohere-transcribe-2.0-nano-gguf',
      'e964315c3683c5c767418452ccce0819f455ac11',
      'cohere-transcribe-2.0-nano-Q8_0.gguf',
    ),
    bytes: 527_797_280,
    sha256: '2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89',
    licence: 'Apache 2.0, by Cohere',
    languages: ['en', 'zh', 'ja', 'ko', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'pl', 'el', 'vi', 'ar'],
  },
  {
    id: 'qwen3-asr-0.6b',
    name: 'Qwen3-ASR 0.6B',
    goodFor:
      'Is given the paper’s words before it listens. Slower, and now and then it writes those words by itself. 30 languages.',
    ...from(
      'Qwen3-ASR-0.6B-gguf',
      '7e7c69a577fa2725dfedbe34b5e999336e30a19b',
      'Qwen3-ASR-0.6B-Q8_0.gguf',
    ),
    bytes: 850_423_456,
    sha256: 'f081b2d5e23bd669d92cc331d722a8a0681943b8e6f34b48996fd5c319b5acd8',
    licence: 'Apache 2.0, by Alibaba’s Qwen team',
    languages: [
      ...(['en', 'zh', 'yue', 'ja', 'ko', 'fr', 'de', 'es', 'it', 'pt'] as const),
      ...(['nl', 'pl', 'el', 'vi', 'ar'] as const),
    ],
    takesWords: true,
  },
];

/** The person's choice, one of their settings and the same for every paper. */
export interface DictationChoice {
  use: 'system' | 'own';
  model: SpeechModelId;
  language: 'auto' | SpeechLanguage;
  /** Near-misses of the paper's words are put right. */
  putsRight: boolean;
  /** Words of the person's own, which go first. */
  words: string[];
}

/** Where the choice is kept: `settings.json` in the app's data folder. */
export const DICTATION_SETTING = 'palimtex.app.dictation';

/** More than anybody lists by hand, few enough to compare every word with. */
const MOST_WORDS = 200;

export const speechModel = (id: unknown): SpeechModel | undefined =>
  SPEECH_MODELS.find((model) => model.id === id);

/** The choice from what was saved, which may be typed by hand: what cannot be is as by default. */
export function dictationChoice(saved: unknown): DictationChoice {
  const { use, model, language, putsRight, words } = (saved ?? {}) as Partial<
    Record<keyof DictationChoice, unknown>
  >;
  const listed = Array.isArray(words) ? words : [];
  return {
    use: use === 'own' ? 'own' : 'system',
    model: (speechModel(model) ?? SPEECH_MODELS[0]!).id,
    language:
      typeof language === 'string' && Object.hasOwn(SPEECH_LANGUAGES, language)
        ? (language as SpeechLanguage)
        : 'auto',
    putsRight: putsRight !== false,
    words: [
      ...new Set(
        listed.flatMap((word) => (typeof word === 'string' && word.trim() ? [word.trim()] : [])),
      ),
    ].slice(0, MOST_WORDS),
  };
}

/** A size as Finder and the models' own pages give it, in thousands: 253 MB. */
export const roomInWords = (bytes: number): string =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`;

/** What there is of a model on this computer. */
export interface SpeechModelState {
  id: SpeechModelId;
  /** `part`: a download that was stopped, which goes on where it was. */
  state: 'none' | 'part' | 'downloading' | 'here';
  /** The room it takes on the disk now. */
  onDisk: number;
  /** Why the last download did not work, in words. */
  problem?: string;
}

export interface SpeechModelsDto {
  folder: string;
  models: SpeechModelState[];
}

/** Where in the paper Dictate was pressed, as far as is known: whose words are nearest. */
export interface DictationPlace {
  /** In the opened folder, or a path of its own. */
  file: string;
  /** In the file's text. */
  offset?: number;
}

/** One recording to write down. */
export interface SpeechAsked {
  model: SpeechModelId;
  language: DictationChoice['language'];
  /** The paper's words, for a model that takes them. */
  words: readonly string[];
}

/** What was said, or why it could not be written down, in words. */
export type SpeechWritten = { text: string } | { problem: string };

/** What the page is told when it may listen. */
export type DictationBegun = Pick<SpeechAsked, 'model' | 'language'>;

export interface DictationSaid {
  text: string;
  /** Its words that the system's spelling accepts, in any language. */
  spelledRight: string[];
}

/** What a box and its button show. */
export type DictationShown = 'off' | 'listening' | 'writing';
export const DICTATE_LABELS: Record<DictationShown, string> = {
  off: 'Dictate',
  listening: 'Listening… Stop',
  writing: 'Writing…',
};
export const DICTATE_TITLES: Record<DictationShown, string> = {
  off: 'Dictate',
  listening: 'Listening. Press to stop, or press Escape, and what you said is written here.',
  writing: 'Writing down what you said',
};

const JOINED = /[\p{L}\p{N}.,;:!?%)\]}"'’”]$/u;
const NO_SPACES =
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|[，。！？；：、（）「」]/u;

/** What was said as it goes in between what is written there: a space where typing has one. */
export function spaced(before: string, said: string, after: string): string {
  const text = said.trim();
  if (!text) return '';
  const last = [...before].at(-1) ?? '';
  const [first = '', next = ''] = [[...text][0], [...after][0]];
  const end = [...text].at(-1) ?? '';
  const apart = (left: string, right: string) => !NO_SPACES.test(left) && !NO_SPACES.test(right);
  const lead = JOINED.test(last) && /[\p{L}\p{N}("'“‘]/u.test(first) && apart(last, first);
  const tail = /[\p{L}\p{N}]/u.test(next) && JOINED.test(end) && apart(end, next);
  return `${lead ? ' ' : ''}${text}${tail ? ' ' : ''}`;
}
