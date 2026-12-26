/**
 * A text kept of a file, opened from Compare with: read in the source editor, said to be a kept
 * text above it, with what differs from the file as it is now marked, and Put This Text Back. The
 * rules are in kept-text-rules.ts.
 */
import type { Extension } from '@codemirror/state';
import { showPanel } from '@codemirror/view';
import type { KeptBeforePutBack, KeptTextDto, KeptTextParams, UriDto } from '../shared/protocol.js';
import { h } from './dom.js';
import { keptMarks, markedText, putBack, saysMarks, type PutBackDeps } from './kept-text-rules.js';
import { baseName } from './labels.js';
import { TextEditorView } from './text-editor.js';

export interface KeptTextDeps extends Pick<PutBackDeps, 'openSource' | 'save'> {
  /** The kept text and the file as they are now. */
  read(params: KeptTextParams): Promise<KeptTextDto>;
  makeRoom(params: KeptTextParams): Promise<KeptBeforePutBack>;
  /** The paper's PDF, with what changed since this text was kept. */
  compareInPdf(params: KeptTextParams): void;
  /** It is in its file, which is saved. */
  isBack(file: string): void;
  error(words: string): void;
}

/** A kept text has an address of its own: it is not its file. */
export const keptTextUri = ({ id }: KeptTextParams, file: string): UriDto => ({
  scheme: 'palimtex-kept',
  authority: id,
  path: `/${file}`,
  query: '',
  fragment: '',
});

export class KeptTextView {
  readonly uri: UriDto;
  readonly text: TextEditorView;
  private marksShown = true;
  private isWorking = false;
  private refreshing: Promise<void> | undefined;
  private refreshAgain = false;
  private readonly put = h(
    'button',
    { class: 'button small', onclick: () => void this.putBack() },
    'Put This Text Back',
  );
  private readonly inPdf = h(
    'button',
    { class: 'button quiet small', onclick: () => this.deps.compareInPdf(this.params) },
    'Show Changes in the PDF',
  );
  private readonly box = h('input', {
    type: 'checkbox',
    checked: true,
    onchange: () => {
      this.marksShown = this.box.checked;
      this.draw();
    },
  });
  private readonly said = h('span', { class: 'kept-said', role: 'status' });
  private readonly legend = h('span', { class: 'kept-legend' });
  private readonly bar = h(
    'div',
    { class: 'kept-bar' },
    this.put,
    this.inPdf,
    h('label', { class: 'kept-toggle' }, this.box, 'Mark what differs'),
    this.said,
    this.legend,
  );
  private readonly barPanel = showPanel.of(() => ({ top: true, dom: this.bar }));

  constructor(
    readonly params: KeptTextParams,
    private kept: KeptTextDto,
    private readonly deps: KeptTextDeps,
  ) {
    this.uri = keptTextUri(params, kept.file);
    const nothing = () => undefined;
    this.text = new TextEditorView(
      `kept:${params.document}:${params.id}`,
      this.uri,
      // It is no document of the host's: its text is here already and never changes.
      { request: <T>() => Promise.resolve(kept.text as T) },
      { selection: nothing, jumped: nothing, save: nothing },
    );
    const [name, file] = [baseName(kept.file), kept.file];
    // The PDF marks what changed in the text; a bibliography or a style is compared here only.
    this.inPdf.classList.toggle('hidden', !/\.tex$/i.test(file));
    this.legend.append(
      h('ins', { class: 'only-in-kept' }, 'only in this text'),
      h('del', { class: 'only-in-file' }, `only in ${name}`),
    );
    void this.text.whenReady().then(() => {
      const [first] = this.marks();
      this.draw();
      if (first) this.text.revealOffset(first.from);
    });
  }

  get name(): string {
    return this.kept.name;
  }

  get file(): string {
    return this.kept.file;
  }

  /** The file may have another text now: compared again. */
  refresh(): Promise<void> {
    this.refreshAgain = true;
    this.refreshing ??= (async () => {
      while (this.refreshAgain) {
        this.refreshAgain = false;
        // Not to be read just now: what is shown stays, and the next change asks again.
        this.kept = await this.deps.read(this.params).catch(() => this.kept);
      }
      this.draw();
    })().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private marks() {
    const { now, text } = this.kept;
    return now ? keptMarks(now.join('\n'), text.lines.join('\n')) : [];
  }

  private draw(): void {
    const { now, whyNot, text, file } = this.kept;
    const marks = this.marks();
    const canPutBack = whyNot === undefined && marks.length > 0;
    this.put.classList.toggle('hidden', !canPutBack);
    this.put.disabled = this.isWorking;
    this.said.textContent = [whyNot, now && saysMarks(marks.length, file)]
      .filter(Boolean)
      .join(' ');
    this.legend.classList.toggle('hidden', !this.marksShown || marks.length === 0);
    this.box.parentElement!.classList.toggle('hidden', marks.length === 0);
    const more: Extension = [this.barPanel, this.marksShown ? markedText(marks) : []];
    this.text.setReadOnly(text.whyReadOnly, more);
  }

  private async putBack(): Promise<void> {
    if (this.isWorking) return;
    this.isWorking = true;
    this.draw();
    try {
      const done = await putBack({
        ...this.deps,
        file: this.file,
        makeRoom: () => this.deps.makeRoom(this.params),
      });
      if ('whyNot' in done) this.deps.error(done.whyNot);
      else if (done.saved) this.deps.isBack(this.file);
    } catch (error) {
      this.deps.error(error instanceof Error ? error.message : String(error));
    } finally {
      this.isWorking = false;
      await this.refresh();
    }
  }
}
