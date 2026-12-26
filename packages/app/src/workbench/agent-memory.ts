/**
 * The Agent tab's Memory page: the person's own instructions (for this paper, theirs alone or
 * with co-authors, and for every paper), and the short notes the agent keeps with this paper,
 * each of which can be changed, deleted, or brought in from another paper. Taking it all to
 * another computer is ./agent-memory-file.ts.
 */
import {
  INSTRUCTIONS_FOR,
  type AgentInstructionsFor,
  type AgentMemoryDto,
  type AgentNoteDto,
  type AgentPaperNotesDto,
} from '../shared/agent.js';
import { INSTRUCTIONS_LABELS, MemoryFilePart, attempt } from './agent-memory-file.js';
import type { AgentClient } from './agent-view.js';
import { h, icon } from './dom.js';
import { count, dayLabel } from './labels.js';

export interface MemoryPageDeps {
  call: AgentClient;
  recentPapers(): Promise<{ folder: string; title: string }[]>;
  /** This paper's title. */
  paperTitle(): string;
}

const ON_THIS_COMPUTER = 'Stays on this computer.';
const FIELDS: Record<AgentInstructionsFor, { kept: string; example: string }> = {
  mine: { kept: ON_THIS_COMPUTER, example: 'ask me before cutting anything' },
  paper: {
    kept: 'Kept in the paper’s folder, so co-authors have it too.',
    example: 'the limit is eight pages; leave the proofs alone',
  },
  everywhere: {
    kept: ON_THIS_COMPUTER,
    example: 'British spelling; short sentences; explain each change',
  },
};

const SAVE_AFTER_MS = 800;

export class MemoryPage {
  readonly element = h('div', { class: 'agent-page agent-memory', tabIndex: -1 });
  private memory: AgentMemoryDto | undefined;
  private readonly fields: Record<AgentInstructionsFor, InstructionsField>;
  private readonly notes = h('div', { class: 'agent-notes' });
  private readonly add: HTMLInputElement;
  private readonly problem = h('p', { class: 'agent-problem hidden' });
  /** The note being changed. */
  private editing: string | undefined;
  /** Other papers with notes, while one is being chosen from. */
  private importing: { papers: AgentPaperNotesDto[]; from?: AgentPaperNotesDto } | undefined;
  private imported: string | undefined;
  private readonly importPart = h('div', { class: 'agent-import' });

  constructor(private readonly deps: MemoryPageDeps) {
    const field = (where: AgentInstructionsFor) =>
      new InstructionsField(
        INSTRUCTIONS_LABELS[where],
        FIELDS[where].kept,
        `For example: ${FIELDS[where].example}`,
        (text) => this.attempt(() => deps.call('writeInstructions', where, text)),
      );
    this.fields = {
      mine: field('mine'),
      paper: field('paper'),
      everywhere: field('everywhere'),
    };
    this.add = h('input', {
      class: 'field',
      type: 'text',
      placeholder: 'Something to remember about this paper',
      'aria-label': 'New note',
    });
    this.element.append(
      h(
        'div',
        { class: 'agent-page-head' },
        h('h2', {}, 'Instructions and memory'),
        h('p', { class: 'muted' }, 'The agent reads all of this before every answer.'),
      ),
      this.problem,
      h(
        'section',
        { class: 'agent-section' },
        h('h3', {}, 'Your instructions'),
        INSTRUCTIONS_FOR.map((where) => this.fields[where].element),
      ),
      h(
        'section',
        { class: 'agent-section' },
        h('h3', {}, 'Notes about this paper'),
        h(
          'p',
          { class: 'agent-row-hint' },
          'The agent adds one by itself when you tell it something that should last. Kept in the paper’s folder, so co-authors have them too.',
        ),
        this.notes,
        h(
          'form',
          {
            class: 'agent-add-note',
            onsubmit: (event: Event) => {
              event.preventDefault();
              const text = this.add.value.trim();
              if (!text) return;
              void this.attempt(async () => {
                await deps.call('saveNote', text);
                this.add.value = '';
              });
            },
          },
          this.add,
          h('button', { class: 'button', type: 'submit' }, 'Add'),
        ),
        this.importPart,
      ),
      new MemoryFilePart({
        call: deps.call,
        memory: () => this.memory,
        paperTitle: deps.paperTitle,
      }).element,
    );
  }

  async read(): Promise<void> {
    await this.attempt(async () => {
      this.memory = await this.deps.call('memory');
      for (const where of INSTRUCTIONS_FOR) {
        this.fields[where].set(this.memory.instructions[where]);
      }
      this.draw();
      if (this.memory.problem) throw new Error(this.memory.problem);
    });
  }

  /** Do something and show why it did not work, if it did not. */
  private attempt(act: () => Promise<unknown>): Promise<boolean> {
    return attempt(this.problem, act);
  }

  private draw(): void {
    const notes = this.memory?.notes ?? [];
    this.notes.replaceChildren(
      ...(notes.length > 0
        ? notes.map((note) => (note.id === this.editing ? this.editNote(note) : this.note(note)))
        : [h('p', { class: 'muted' }, 'None yet.')]),
    );
    this.drawImport();
  }

  private note(note: AgentNoteDto): HTMLElement {
    const who = note.from ? `From ${note.from}` : note.by === 'you' ? 'You' : 'Agent';
    return h(
      'div',
      { class: 'agent-memory-note' },
      h('p', {}, note.text),
      h(
        'div',
        { class: 'agent-memory-meta' },
        h('span', {}, `${who}  ·  ${dayLabel(new Date(note.savedAt))}`),
        h(
          'button',
          {
            class: 'link',
            onclick: () => {
              this.editing = note.id;
              this.draw();
              this.notes.querySelector('textarea')?.focus();
            },
          },
          'Change',
        ),
        h(
          'button',
          {
            class: 'link',
            onclick: () => void this.attempt(() => this.deps.call('removeNote', note.id)),
          },
          'Delete',
        ),
      ),
    );
  }

  private editNote(note: AgentNoteDto): HTMLElement {
    const field = h('textarea', { class: 'field', rows: 3, 'aria-label': 'Note' });
    field.value = note.text;
    const done = () => {
      this.editing = undefined;
      this.draw();
    };
    return h(
      'form',
      {
        class: 'agent-edit-note',
        onsubmit: (event: Event) => {
          event.preventDefault();
          void this.attempt(async () => {
            await this.deps.call('updateNote', note.id, field.value);
            done();
          });
        },
      },
      field,
      h(
        'div',
        { class: 'agent-notice-actions' },
        h('button', { class: 'button small', type: 'submit' }, 'Save'),
        h('button', { class: 'button quiet small', type: 'button', onclick: done }, 'Cancel'),
      ),
    );
  }

  // ---------------------------------------------------------------------------------------------
  // From another paper

  private drawImport(): void {
    const { importing } = this;
    if (!importing) {
      this.importPart.replaceChildren(
        h(
          'button',
          { class: 'button quiet small', onclick: () => void this.startImport() },
          'Bring in notes from another paper',
        ),
        ...(this.imported ? [h('span', { class: 'agent-row-hint' }, this.imported)] : []),
      );
      return;
    }
    const cancel = h(
      'button',
      {
        class: 'button quiet small',
        type: 'button',
        onclick: () => {
          this.importing = undefined;
          this.drawImport();
        },
      },
      'Cancel',
    );
    const { papers, from } = importing;
    if (!from) {
      this.importPart.replaceChildren(
        papers.length > 0
          ? h(
              'div',
              { class: 'rows' },
              papers.map((paper) =>
                h(
                  'button',
                  {
                    class: 'row',
                    onclick: () => {
                      this.importing = { papers, from: paper };
                      this.drawImport();
                    },
                  },
                  h('span', { class: 'row-label' }, paper.title),
                  h('span', { class: 'row-detail' }, count(paper.notes.length, 'note')),
                  icon('chevronRight'),
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'None of the papers you opened before has notes.'),
        cancel,
      );
      return;
    }
    const boxes = from.notes.map((note) =>
      h('input', { type: 'checkbox', checked: true, value: note.id }),
    );
    const go = h('button', { class: 'button small', type: 'submit' });
    const update = () => {
      const chosen = boxes.filter((box) => box.checked).length;
      go.textContent = `Bring in ${count(chosen, 'note')}`;
      go.disabled = chosen === 0;
    };
    for (const box of boxes) box.addEventListener('change', update);
    update();
    this.importPart.replaceChildren(
      h(
        'form',
        {
          class: 'agent-choose-notes',
          onsubmit: (event: Event) => {
            event.preventDefault();
            const ids = boxes.filter((box) => box.checked).map((box) => box.value);
            void this.attempt(async () => {
              const { folder, title } = from;
              const result = await this.deps.call('importNotes', { folder, title }, ids);
              this.importing = undefined;
              this.imported = [
                `${count(result.added, 'note')} brought in`,
                ...(result.alreadyHere > 0 ? [`${result.alreadyHere} already here`] : []),
              ].join(', ');
              this.drawImport();
            });
          },
        },
        h('p', { class: 'muted' }, from.title),
        from.notes.map((note, index) =>
          h('label', { class: 'agent-choice' }, boxes[index]!, h('span', {}, note.text)),
        ),
        h('div', { class: 'agent-notice-actions' }, go, cancel),
      ),
    );
  }

  private async startImport(): Promise<void> {
    this.imported = undefined;
    await this.attempt(async () => {
      const papers = await this.deps.call('papersWithNotes', await this.deps.recentPapers());
      this.importing = { papers };
      this.drawImport();
    });
  }
}

/** A text kept as it is typed, and said to be. */
class InstructionsField {
  readonly element: HTMLElement;
  private readonly field: HTMLTextAreaElement;
  private readonly status = h('span', { class: 'agent-row-hint' });
  private timer: ReturnType<typeof setTimeout> | undefined;
  private saved = '';

  constructor(
    label: string,
    kept: string,
    placeholder: string,
    private readonly save: (text: string) => Promise<boolean>,
  ) {
    this.field = h('textarea', { class: 'field', rows: 3, placeholder });
    this.field.addEventListener('input', () => {
      this.status.textContent = '';
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.keep(), SAVE_AFTER_MS);
    });
    this.field.addEventListener('blur', () => void this.keep());
    this.element = h(
      'label',
      { class: 'agent-instructions' },
      h('span', { class: 'agent-instructions-label' }, h('span', {}, label), this.status),
      h('span', { class: 'agent-row-hint' }, kept),
      this.field,
    );
  }

  /** As it is kept now, unless the person is typing here. */
  set(text: string): void {
    this.saved = text;
    if (document.activeElement !== this.field) this.field.value = text;
  }

  private async keep(): Promise<void> {
    clearTimeout(this.timer);
    const text = this.field.value;
    if (text.trim() === this.saved.trim()) return;
    if (!(await this.save(text))) return;
    this.saved = text;
    this.status.textContent = 'Saved';
  }
}
