/**
 * Pictures in comments, as every box that takes them and every card that shows them draws them:
 * Document View, PDF View, the review sidebar and its pages, and the desktop app's Agent tab.
 * What may be added, and what is said when it may not, is core's (`picture-rules`); the file goes
 * to the host at once, which keeps it with the draft, so that a box only holds what it is named by.
 */
import {
  MAX_PICTURES,
  PICTURES_GO_ALONG,
  PICTURE_NOT_HERE,
  PICTURE_TYPES,
  type CommentPicture,
  pictureFileName,
  pictureLabel,
  pictureTooLarge,
  tooManyPictures,
} from '@palimtex/core/browser';

/** View to host: keep this file with the drafts. Answered with a {@link PictureAnswer}. */
export interface PictureAddMessage {
  type: 'picture.add';
  addId: string;
  /** Base64. */
  data: string;
  name?: string;
}

/** View to host: show a picture of a card, or of a box (`draft`), as large as the window lets it. */
export interface PictureOpenMessage {
  type: 'picture.open';
  picture: CommentPicture;
  label: string;
  draft?: true;
}

/** Host to view: what an entry names the picture by, or why it is not taken. */
export type PictureAnswer = { addId: string } & (
  { type: 'picture.added'; picture: CommentPicture } | { type: 'picture.refused'; message: string }
);

/** A picture on a card, as the host lists it. */
export interface PictureView {
  picture: CommentPicture;
  label: string;
  /** Its file in the paper's folder; absent while it is not there, or not to be drawn. */
  file?: string;
  /** Why it is not drawn though it is there. */
  problem?: string;
}

/** A picture's address, or one that has to be asked for first (the desktop app's window). */
export type PictureSource = string | Promise<string | undefined>;

/** What is said of a page's pictures: where they go, and of one that is not there. */
export interface PictureWords {
  along: string;
  missing: string;
}
const OF_COMMENTS: PictureWords = { along: PICTURES_GO_ALONG, missing: PICTURE_NOT_HERE };

/** What a page does with pictures; one per page. */
export interface PictureDesk {
  /** When they are not a comment's, which goes to co-authors. */
  readonly words?: PictureWords;
  /** Keep a file with the drafts. */
  add(data: string, name: string | undefined): Promise<PictureAnswer>;
  /** Where the page gets a picture of a box from; undefined when it is not there. */
  srcOf(picture: CommentPicture): PictureSource;
  open(picture: CommentPicture, label: string, src: string): void;
}

/** The pictures of one box, wherever it keeps them: read and changed also once it is closed. */
export interface PicturePlace {
  get(): readonly CommentPicture[];
  set(pictures: readonly CommentPicture[]): void;
  /**
   * Pictures are on their way here: a place that can move meanwhile, with the words the box is on,
   * is followed until what this gives is called.
   */
  follow?(): () => void;
}

/** The desk of a VS Code webview: files and answers travel as messages. */
export class WebviewPictureDesk implements PictureDesk {
  private readonly waiting = new Map<string, (answer: PictureAnswer) => void>();
  private count = 0;

  constructor(
    private readonly post: (message: PictureAddMessage | PictureOpenMessage) => void,
    /** Shown over this page; without it the host is asked to, where the page is a narrow one. */
    private readonly showHere?: (src: string, label: string) => void,
    /** Where the host keeps the drafts' pictures, as its page says (`data-draft-pictures`). */
    private readonly base = document.querySelector<HTMLElement>('[data-draft-pictures]')?.dataset
      .draftPictures ?? '',
  ) {}

  add(data: string, name: string | undefined): Promise<PictureAnswer> {
    const addId = `picture-${Date.now().toString(36)}-${(this.count += 1)}`;
    return new Promise((resolve) => {
      this.waiting.set(addId, resolve);
      this.post({ type: 'picture.add', addId, data, ...(name ? { name } : {}) });
    });
  }

  /** Give a host message to whoever waits for it; false when it is not about a picture. */
  answered(message: { type?: unknown }): boolean {
    if (message.type !== 'picture.added' && message.type !== 'picture.refused') return false;
    const answer = message as PictureAnswer;
    this.waiting.get(answer.addId)?.(answer);
    this.waiting.delete(answer.addId);
    return true;
  }

  srcOf(picture: CommentPicture): string {
    return `${this.base}/${pictureFileName(picture)}`;
  }

  open(picture: CommentPicture, label: string, src: string): void {
    if (this.showHere) this.showHere(src, label);
    else this.post({ type: 'picture.open', picture, label, draft: true });
  }
}

function base64Of(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    });
    reader.addEventListener('error', () => reject(reader.error ?? new Error('not read')));
    reader.readAsDataURL(file);
  });
}

/** What the browser calls a picture that never was a file. */
const PASTED_NAME = 'image.png';

/**
 * The files of a paste. None when it has words: text pasted stays text, also when the program it
 * was copied in put a picture of it on the clipboard too. A file copied in the Finder brings its
 * own name as words, which is no text to paste.
 */
export function pastedFiles(data: Pick<DataTransfer, 'files' | 'getData'>): File[] {
  const files = [...data.files];
  const words = data.getData('text/plain').trim();
  const names = new Set(files.map((file) => file.name));
  const isNames = words.split(/\r?\n/).every((line) => names.has(line.split('/').at(-1)!.trim()));
  return words && !isNames ? [] : files;
}

/**
 * What a box that takes pictures shows: each picture small with a way to take it out, who gets
 * them, and why one was not taken; and the button that chooses files.
 */
export class PictureTray {
  readonly element: HTMLElement;
  readonly button: HTMLButtonElement;
  private readonly shown: HTMLElement;
  private readonly note: HTMLElement;
  private readonly problem: HTMLElement;
  private readonly chooser: HTMLInputElement;
  /** Files on their way to the host. */
  private adding = 0;
  private settled: Array<(allTaken: boolean) => void> = [];
  private refused = false;
  private isLocked = false;

  constructor(
    private readonly desk: PictureDesk,
    /** The box as it is now; undefined while it is on nothing. */
    private readonly place: () => PicturePlace | undefined,
    /** Where the cursor goes back to; a page can draw its boxes anew. */
    private readonly field: () => HTMLElement | null | undefined,
    /** Why this box takes none now, where some do; else undefined. */
    private readonly whyNone: () => string | undefined = () => undefined,
  ) {
    this.element = document.createElement('div');
    this.element.className = 'palimtex-pictures';
    this.shown = document.createElement('div');
    this.shown.className = 'palimtex-picture-row';
    this.note = document.createElement('div');
    this.note.className = 'palimtex-picture-note';
    const { along } = this.words;
    this.note.textContent = along;
    this.problem = document.createElement('div');
    this.problem.className = 'palimtex-picture-problem';
    this.problem.setAttribute('role', 'alert');
    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.dataset.action = 'add-picture';
    this.button.textContent = 'Add Picture…';
    this.button.title = `Choose a picture, or paste or drop one here. ${along}`;
    this.chooser = document.createElement('input');
    this.chooser.type = 'file';
    this.chooser.accept = PICTURE_TYPES;
    this.chooser.multiple = true;
    this.chooser.hidden = true;
    this.button.addEventListener('click', () => this.chooser.click());
    this.chooser.addEventListener('change', () => {
      const files = [...(this.chooser.files ?? [])];
      this.chooser.value = ''; // The same file can be chosen again.
      this.give(files);
      this.field()?.focus();
    });
    this.element.append(this.shown, this.note, this.problem, this.chooser);
    // Empty until the page asks for what the box holds: it may still be being built.
    for (const part of [this.shown, this.note, this.problem, this.element]) part.hidden = true;
  }

  private get words(): PictureWords {
    return this.desk.words ?? OF_COMMENTS;
  }

  /** Take what is pasted into or dropped on `area`, before the page around it does. */
  takeFrom(area: HTMLElement): void {
    const hasFiles = (ev: DragEvent) => ev.dataTransfer?.types.includes('Files') === true;
    const over = (on: boolean) => area.classList.toggle('palimtex-picture-over', on);
    area.addEventListener('paste', (ev) => {
      const files = ev.clipboardData ? pastedFiles(ev.clipboardData) : [];
      if (files.length === 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      void this.add(
        files,
        files.map(({ name }) => (name === PASTED_NAME ? undefined : name)),
      );
    });
    area.addEventListener('dragover', (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      over(true);
    });
    area.addEventListener('dragleave', (ev) => {
      if (!area.contains(ev.relatedTarget as Node | null)) over(false);
    });
    area.addEventListener('drop', (ev) => {
      over(false);
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.give([...ev.dataTransfer!.files]);
    });
  }

  /** Add files that were dropped where the page heard of them itself: beside the box. */
  give(files: readonly File[]): void {
    void this.add(files);
  }

  /** Nothing is added or taken out while the box is being saved. */
  lock(isLocked: boolean): void {
    this.isLocked = isLocked;
    this.button.disabled = isLocked;
    this.refresh();
  }

  /** Forget why a picture was not taken: the box is another one now, or was sent. */
  forgetProblem(): void {
    this.say(undefined);
  }

  /** Whether a picture is on its way to the host. */
  get isAdding(): boolean {
    return this.adding > 0;
  }

  /**
   * Run `send` once every picture is with the host: at once when none is on its way. Not at all
   * when one was refused meanwhile, so that no comment leaves without it unnoticed; `orElse` then.
   */
  whenReady(send: () => void, orElse?: () => void): void {
    if (this.adding === 0) {
      send();
      return;
    }
    this.settled.push((allTaken) => {
      if (allTaken) send();
      else orElse?.();
    });
  }

  /** Draw what the box holds now. */
  refresh(): void {
    const pictures = this.place()?.get() ?? [];
    this.shown.replaceChildren(
      ...pictures.map((picture, index) =>
        this.small(picture, pictureLabel(pictures, index), index),
      ),
    );
    if (this.adding > 0) {
      const waiting = document.createElement('span');
      waiting.className = 'palimtex-picture-note';
      waiting.textContent = 'Adding…';
      this.shown.append(waiting);
    }
    this.shown.hidden = this.shown.childElementCount === 0;
    this.note.hidden = pictures.length === 0;
    this.element.hidden = this.shown.hidden && this.problem.hidden;
  }

  private small(picture: CommentPicture, label: string, index: number): HTMLElement {
    const box = document.createElement('div');
    box.className = 'palimtex-picture-kept';
    const src = this.desk.srcOf(picture);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'palimtex-picture-remove';
    remove.dataset.action = 'remove-picture';
    remove.textContent = '✕';
    remove.title = 'Remove this picture';
    remove.setAttribute('aria-label', `Remove ${label}`);
    remove.disabled = this.isLocked;
    remove.addEventListener('click', () => {
      const place = this.place();
      if (!place) return;
      place.set(place.get().filter((_, at) => at !== index));
      this.say(undefined);
      this.field()?.focus();
    });
    box.append(
      smallPicture({
        label,
        src,
        open: (now) => this.desk.open(picture, label, now),
        missing: this.words.missing,
      }),
      remove,
    );
    return box;
  }

  private say(problem: string | undefined): void {
    this.problem.textContent = problem ?? '';
    this.problem.hidden = !problem;
    this.refresh();
  }

  /** `names`: what to call them, when not as the files are. */
  private async add(files: readonly File[], names?: readonly (string | undefined)[]) {
    // Where they were added: the box can be on other words by the time the host answers.
    const place = this.place();
    if (!place || this.isLocked || files.length === 0) return;
    const none = this.whyNone();
    if (none) {
      this.say(none);
      return;
    }
    this.refused = false;
    this.adding += 1;
    const arrived = place.follow?.();
    const problems = new Set<string>();
    this.say(undefined);
    try {
      for (const [index, file] of files.entries()) {
        const name = names ? names[index] : file.name;
        if (place.get().length >= MAX_PICTURES) {
          problems.add(tooManyPictures());
          break;
        }
        const problem = pictureTooLarge(file.size, name) ?? (await this.send(place, file, name));
        if (problem) problems.add(problem);
      }
    } finally {
      arrived?.();
      this.adding -= 1;
      if (problems.size > 0) this.refused = true;
      this.say(problems.size > 0 ? [...problems].join(' ') : undefined);
      if (this.adding === 0) {
        for (const settle of this.settled.splice(0)) settle(!this.refused);
      }
    }
  }

  /** Hand a file to the host; why it was not taken, if so. */
  private async send(
    place: PicturePlace,
    file: File,
    name: string | undefined,
  ): Promise<string | undefined> {
    let data: string;
    try {
      data = await base64Of(file);
    } catch {
      return `${name ? `“${name}”` : 'This'} could not be read. Nothing was added.`;
    }
    const answer = await this.desk.add(data, name);
    if (answer.type === 'picture.refused') return answer.message;
    const { picture } = answer;
    // The same picture twice is one.
    if (!place.get().some(({ sha256 }) => sha256 === picture.sha256)) {
      place.set([...place.get(), picture]);
    }
    return undefined;
  }
}

/** A picture drawn small in a box of a set size, so that nothing moves when it arrives. */
function smallPicture({
  label,
  src,
  open,
  missing,
}: {
  label: string;
  src: PictureSource;
  open: (src: string) => void;
  missing: string;
}): HTMLElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'palimtex-picture';
  button.dataset.action = 'open-picture';
  button.title = `${label}: click to see it large`;
  const img = document.createElement('img');
  img.alt = label;
  img.decoding = 'async';
  img.draggable = false;
  const gone = () => button.replaceWith(notHere(label, missing));
  img.addEventListener('error', gone);
  if (typeof src === 'string') img.src = src;
  else {
    src.then((now) => {
      if (now) img.src = now;
      else gone();
    }, gone);
  }
  button.append(img);
  button.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (img.src) open(img.src);
  });
  return button;
}

/** Said in a picture's place. */
function notHere(label: string, why: string): HTMLElement {
  const words = document.createElement('span');
  words.className = 'palimtex-picture-missing';
  words.textContent = `${label}: ${why}`;
  return words;
}

/** The pictures of a comment, reply or message under its words. */
export function pictureRow(
  pictures: readonly PictureView[],
  srcOf: (view: PictureView & { file: string }) => PictureSource,
  open: (view: PictureView, src: string) => void,
  { missing }: Pick<PictureWords, 'missing'> = OF_COMMENTS,
): HTMLElement {
  const row = document.createElement('div');
  row.className = 'palimtex-picture-row';
  for (const view of pictures) {
    if (view.file === undefined) {
      row.append(notHere(view.label, view.problem ?? missing));
      continue;
    }
    const src = srcOf({ ...view, file: view.file });
    row.append(smallPicture({ label: view.label, src, open: (now) => open(view, now), missing }));
  }
  return row;
}

/**
 * A picture over the whole page. Escape, Close and a click beside it close it, and the focus goes
 * back to where it was. Returns what closes it.
 */
export function showPictureLarge(src: string, label: string, closed?: () => void): () => void {
  const before = document.activeElement;
  const cover = document.createElement('div');
  cover.className = 'palimtex-picture-large';
  cover.setAttribute('role', 'dialog');
  cover.setAttribute('aria-modal', 'true');
  cover.setAttribute('aria-label', label);
  const img = document.createElement('img');
  img.alt = label;
  img.src = src;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Close';
  cover.append(img, button);
  const close = () => {
    window.removeEventListener('keydown', onKey, true);
    cover.remove();
    if (before instanceof HTMLElement && before.isConnected) before.focus();
    closed?.();
  };
  // Before anything under it: Escape closes this and not the box it was opened from.
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') close();
    else if (ev.key !== 'Tab') return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };
  window.addEventListener('keydown', onKey, true);
  cover.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (ev.target !== img) close();
  });
  document.body.append(cover);
  button.focus();
  return close;
}
