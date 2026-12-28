/**
 * Dictation of PalimTeX's own in a window (0.2, experimental): one recording at a time, from a
 * press on any box's Dictate to the words at its cursor. The one way in for every box: what
 * records, what writes down and the box itself are handed to it (no DOM, tested). Nothing is sent
 * or saved by speaking: the words are typed, and the person goes on from there.
 */
import type {
  DictationBegun,
  DictationPlace,
  DictationSaid,
  DictationShown,
  SpeechAsked,
  SpeechWritten,
} from '../shared/dictation.js';

/** A text box one speaks into, with its Dictate button. */
export interface DictationBox {
  isInSight(): boolean;
  show(shown: DictationShown): void;
  /**
   * Type it in at the cursor, and show that it is over; false when the box is gone. `heard`: as
   * the model wrote it, before the paper's words were put right.
   */
  put(said: string, heard: string): Promise<boolean>;
}

export interface Recording {
  /** The sound so far, once; the microphone is off after it. */
  stop(): Promise<Float32Array>;
}

export interface DictationDeps {
  /** Whether to listen now; the person was told why not. */
  begin(at?: DictationPlace): Promise<DictationBegun | undefined>;
  /** Listen; `ended` when the microphone goes away. Refused with why, in words. */
  record(ended: () => void): Promise<Recording>;
  /** Make the model ready while the person speaks. */
  prepare(begun: DictationBegun): void;
  /** The words a model is given with the sound; none for one that takes none. */
  wordsFor(begun: DictationBegun): Promise<readonly string[]>;
  write(sound: Float32Array, asked: SpeechAsked): Promise<SpeechWritten>;
  /** What of a text the system's spelling accepts. */
  spelledRight(text: string): string[];
  putRight(said: DictationSaid): Promise<string>;
  tell(message: string): void;
  /** The box is gone: the words are not to be lost. */
  unplaced(said: string): void;
}

/** A microphone somebody forgot is turned off, and what was said written down. */
const LONGEST_MS = 10 * 60_000;
const LOOK_EVERY_MS = 500;

const wordsOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Session {
  box: DictationBox;
  begun?: DictationBegun;
  recording?: Recording;
  timers: ReturnType<typeof setTimeout>[];
  /** Stopped before it listened. */
  isOver?: boolean;
}

export class Dictation {
  private session: Session | undefined;

  constructor(
    private readonly deps: DictationDeps,
    private readonly longestMs = LONGEST_MS,
  ) {}

  get isListening(): boolean {
    return this.session?.recording !== undefined;
  }

  /** Dictate was pressed: listen, or stop and write down, wherever it was pressed. */
  async press(boxOf: () => DictationBox | undefined, at?: DictationPlace): Promise<void> {
    if (this.session) {
      await this.stop();
      return;
    }
    const box = boxOf();
    if (!box) return;
    const session: Session = { box, timers: [] };
    this.session = session;
    try {
      const begun = await this.deps.begin(at);
      if (!begun || session.isOver) {
        this.close(session);
        return;
      }
      session.begun = begun;
      this.deps.prepare(begun);
      const recording = await this.deps.record(() => void this.stop());
      if (session.isOver) {
        void recording.stop();
        this.close(session);
        return;
      }
      session.recording = recording;
    } catch (error) {
      this.close(session);
      this.deps.tell(wordsOf(error));
      return;
    }
    box.show('listening');
    session.timers.push(
      setTimeout(() => void this.stop(), this.longestMs),
      // Nobody is listened to by a button out of sight.
      setInterval(() => {
        if (!box.isInSight()) void this.stop();
      }, LOOK_EVERY_MS),
    );
  }

  /** Stop listening and write down what was said; `press` again and Escape do this. */
  async stop(): Promise<void> {
    const { session } = this;
    if (!session) return;
    const { recording, begun, box } = session;
    if (!recording || !begun) {
      session.isOver = true;
      return;
    }
    session.recording = undefined;
    this.endTimers(session);
    box.show('writing');
    try {
      const sound = await recording.stop();
      const words = await this.deps.wordsFor(begun);
      const written = await this.deps.write(sound, { ...begun, words });
      // The choice changed meanwhile, or its model was deleted.
      if (this.session !== session) return;
      if ('problem' in written) throw new Error(written.problem);
      if (!written.text)
        throw new Error(
          'Nothing was heard. Check that the right microphone is chosen in the system’s sound settings, then try again.',
        );
      const { text } = written;
      const said = await this.deps
        .putRight({ text, spelledRight: this.deps.spelledRight(text) })
        .catch(() => text);
      this.session = undefined;
      if (!(await box.put(said, text))) this.deps.unplaced(said);
    } catch (error) {
      if (this.session !== session) return;
      this.close(session);
      this.deps.tell(wordsOf(error));
    }
  }

  /** Stop without writing anything down. */
  drop(why: string): void {
    const { session } = this;
    if (!session) return;
    session.isOver = true;
    void session.recording?.stop();
    this.close(session);
    this.deps.tell(why);
  }

  private endTimers({ timers }: Session): void {
    for (const timer of timers) clearTimeout(timer);
  }

  private close(session: Session): void {
    this.endTimers(session);
    if (this.session === session) this.session = undefined;
    session.box.show('off');
  }
}
