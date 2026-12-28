/**
 * Pictures in the Agent tab: those the message being written takes along (pasted, dropped on the
 * message box, or chosen), and those of the conversation. The box is the comment boxes' own
 * (`@palimtex/webview-doc`); what it adds goes to the host by the agent's calls.
 */
import { pictureLabel, type CommentPicture } from '@palimtex/core/browser';
import { PictureTray, pictureRow, showPictureLarge } from '@palimtex/webview-doc/pictures';
import { MESSAGE_PICTURES } from '../shared/agent.js';
import type { AgentClient } from './agent-view.js';

export class AgentPictures {
  /** The pictures in the message box. */
  added: readonly CommentPicture[] = [];
  readonly tray: PictureTray;
  /** Each picture asked for, by its content. */
  private readonly asked = new Map<string, Promise<string | undefined>>();

  constructor(
    private readonly call: AgentClient,
    input: HTMLElement,
    /** The message box has other pictures now. */
    private readonly changed: () => void = () => undefined,
  ) {
    let count = 0;
    const place = {
      get: () => this.added,
      set: (pictures: readonly CommentPicture[]) => {
        this.added = pictures;
        this.changed();
      },
    };
    this.tray = new PictureTray(
      {
        words: MESSAGE_PICTURES,
        add: async (data, name) => {
          const addId = String((count += 1));
          const answer = await call('addPicture', data, name).catch((error: unknown) => ({
            refused: error instanceof Error ? error.message : String(error),
          }));
          return 'picture' in answer
            ? { type: 'picture.added', addId, picture: answer.picture }
            : { type: 'picture.refused', addId, message: answer.refused };
        },
        srcOf: (picture) => this.srcOf(picture),
        open: (_picture, label, src) => showPictureLarge(src, label),
      },
      () => place,
      () => input,
    );
    this.tray.button.classList.add('button', 'quiet', 'small');
  }

  /** What Ask brings along from the comment box, beside what is there already. */
  addAll(pictures: readonly CommentPicture[]): void {
    const isNew = ({ sha256 }: CommentPicture) => !this.added.some((p) => p.sha256 === sha256);
    this.added = [...this.added, ...pictures.filter(isNew)];
    this.tray.refresh();
  }

  /** Those of the message that goes out now; the box is empty after. */
  take(): readonly CommentPicture[] {
    const pictures = this.added;
    this.added = [];
    this.tray.forgetProblem();
    return pictures;
  }

  /** The pictures of a message in the conversation, small; one opens over the window. */
  row(pictures: readonly CommentPicture[]): HTMLElement {
    return pictureRow(
      pictures.map((picture, index) => ({
        picture,
        label: pictureLabel(pictures, index),
        file: '',
      })),
      ({ picture }) => this.srcOf(picture),
      ({ label }, src) => showPictureLarge(src, label),
      MESSAGE_PICTURES,
    );
  }

  private srcOf(picture: CommentPicture): Promise<string | undefined> {
    const known = this.asked.get(picture.sha256);
    if (known) return known;
    const src = this.call('picture', picture);
    this.asked.set(picture.sha256, src);
    // One that is not here yet can be asked for again.
    const forget = () => this.asked.delete(picture.sha256);
    src.then((found) => found ?? forget(), forget);
    return src;
  }
}
