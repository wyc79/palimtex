/**
 * The microphone (0.2): one recording as every speech model takes it, one channel at 16 kHz. The
 * system is asked for the microphone in the main process before this is called.
 */
import { SOUND_RATE } from '../speech/pauses.js';
import type { Recording } from './dictation.js';

const inWords = (error: unknown): Error => {
  const { name } = (error ?? {}) as { name?: string };
  if (name === 'NotFoundError' || name === 'OverconstrainedError')
    return new Error('No microphone was found. Connect one, then press Dictate again.');
  if (name === 'NotAllowedError')
    return new Error(
      'PalimTeX may not use the microphone. Allow it in the system’s privacy settings, then press Dictate again.',
    );
  return new Error(
    'The microphone could not be used. Another program may be using it: close that one, then press Dictate again.',
  );
};

export async function record(ended: () => void): Promise<Recording> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    throw inWords(error);
  }
  const release = () => {
    for (const track of stream.getTracks()) track.stop();
  };
  // The page's sound comes at the rate models take: the browser converts it.
  const context = new AudioContext({ sampleRate: SOUND_RATE });
  try {
    await context.audioWorklet.addModule('microphone-worklet.js');
  } catch (error) {
    release();
    void context.close();
    throw inWords(error);
  }
  const worklet = new AudioWorkletNode(context, 'palimtex-microphone', {
    numberOfOutputs: 0,
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  const pieces: Float32Array[] = [];
  const over = new Promise<void>((resolve) => {
    worklet.port.onmessage = ({ data }: MessageEvent<Float32Array | 'over'>) => {
      if (data === 'over') resolve();
      else pieces.push(data);
    };
  });
  const source = context.createMediaStreamSource(stream);
  source.connect(worklet);
  for (const track of stream.getAudioTracks()) track.addEventListener('ended', ended);
  return {
    async stop() {
      worklet.port.postMessage('stop');
      // A context the system suspended does not answer any more.
      await Promise.race([over, new Promise((resolve) => setTimeout(resolve, 500))]);
      source.disconnect();
      release();
      await context.close();
      const sound = new Float32Array(pieces.reduce((sum, { length }) => sum + length, 0));
      let at = 0;
      for (const piece of pieces) {
        sound.set(piece, at);
        at += piece.length;
      }
      return sound;
    },
  };
}
