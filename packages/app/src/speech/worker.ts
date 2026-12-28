/**
 * The process a speech model runs in (an Electron utility process, or plain Node in a trial): the
 * model kept ready between recordings, one recording at a time. It opens the model's file and
 * nothing else, and never the network. The runner is transcribe.cpp (`transcribe-cpp`).
 */
import type { TranscribeModel } from 'transcribe-cpp';
import { spaced } from '../shared/dictation.js';
import { RpcEndpoint, type RpcMessage } from '../shared/rpc.js';
import { speechParts } from './pauses.js';
import { withoutList } from './put-right.js';
import { WorkerMethods, type SpeechFile, type SpeechToWrite } from './recogniser.js';

let ready: { file: string; model: Promise<TranscribeModel> } | undefined;

function modelOf(file: string): Promise<TranscribeModel> {
  if (ready?.file === file) return ready.model;
  const before = ready?.model;
  const model = (async () => {
    (await before?.catch(() => undefined))?.dispose();
    const { TranscribeModel: Runner } = await import('transcribe-cpp');
    return Runner.load(file);
  })();
  const mine = { file, model };
  ready = mine;
  // One that did not load is tried again the next time.
  model.catch(() => {
    if (ready === mine) ready = undefined;
  });
  return model;
}

async function write({ file, sound, language, words, takesWords }: SpeechToWrite): Promise<string> {
  const parts = speechParts(sound);
  if (parts.length === 0) return '';
  const model = await modelOf(file);
  let said = '';
  for (const part of parts) {
    const { text } = await model.transcribe(part, {
      timestamps: 'none',
      ...(language !== 'auto' && model.capabilities.languages.includes(language)
        ? { language }
        : {}),
      // Without "um" and words begun twice, where a model can.
      ...(model.supports('transcript_style') ? { transcriptStyle: 'clean' as const } : {}),
      ...(takesWords && words.length > 0 && model.supports('vocabulary')
        ? { vocabulary: words }
        : {}),
    });
    // As typing goes on: no space between two sentences in Chinese.
    said += spaced(said, takesWords ? withoutList(text, words) : text, '');
  }
  return said;
}

const rpc = new RpcEndpoint({
  send: (message) => process.parentPort.postMessage(message),
  onMessage: (listener) =>
    process.parentPort.on('message', (event) => listener(event.data as RpcMessage)),
});
rpc.handle(WorkerMethods.prepare, async ({ file }: SpeechFile) => {
  await modelOf(file);
});
let turn: Promise<unknown> = Promise.resolve();
rpc.handle(WorkerMethods.write, (speech: SpeechToWrite) => {
  const mine = turn.then(() => write(speech));
  turn = mine.catch(() => undefined);
  return mine;
});
