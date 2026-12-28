/**
 * Runs in the browser's sound thread (an AudioWorklet): hands the microphone's sound to the page
 * in pieces of an eighth of a second, and the rest when it is told to stop.
 */
declare const registerProcessor: (name: string, processor: unknown) => void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

const PIECE = 2048;

class Microphone extends AudioWorkletProcessor {
  private piece = new Float32Array(PIECE);
  private at = 0;
  private isOver = false;

  constructor() {
    super();
    this.port.onmessage = () => {
      this.hand();
      this.isOver = true;
      this.port.postMessage('over');
    };
  }

  private hand(): void {
    if (this.at > 0) this.port.postMessage(this.piece.slice(0, this.at));
    this.at = 0;
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.isOver) return false;
    const channel = inputs[0]?.[0];
    if (channel) {
      if (this.at + channel.length > PIECE) this.hand();
      this.piece.set(channel, this.at);
      this.at += channel.length;
    }
    return true;
  }
}

registerProcessor('palimtex-microphone', Microphone);
