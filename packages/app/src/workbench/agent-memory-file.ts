/**
 * The end of the Agent tab's Memory page (KF-D68): the person's instructions and the paper's notes
 * saved to a file, and loaded from one on another computer. What would replace something here is
 * shown beside it and replaced only when the person ticks it.
 */
import {
  INSTRUCTIONS_FOR,
  type AgentInstructionsFor,
  type AgentMemoryDto,
  type AgentMemoryFileDto,
} from '../shared/agent.js';
import type { AgentClient } from './agent-view.js';
import { h } from './dom.js';
import { count, dayLabel } from './labels.js';

export const INSTRUCTIONS_LABELS: Record<AgentInstructionsFor, string> = {
  mine: 'For this paper, only you',
  paper: 'For this paper, with co-authors',
  everywhere: 'For every paper, only you',
};

/** Do something and show why it did not work, if it did not. */
export async function attempt(problem: HTMLElement, act: () => Promise<unknown>): Promise<boolean> {
  let why = '';
  try {
    await act();
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  problem.textContent = why;
  problem.classList.toggle('hidden', !why);
  return !why;
}

export interface MemoryFileDeps {
  call: AgentClient;
  memory(): AgentMemoryDto | undefined;
  paperTitle(): string;
}

export class MemoryFilePart {
  readonly element: HTMLElement;
  private readonly problem = h('p', { class: 'agent-problem hidden' });
  private readonly part = h('div', { class: 'agent-file' });

  constructor(private readonly deps: MemoryFileDeps) {
    this.element = h(
      'section',
      { class: 'agent-section' },
      h('h3', {}, 'On another computer'),
      this.part,
      this.problem,
    );
    this.start();
  }

  private start(done?: string): void {
    this.part.replaceChildren(
      h(
        'p',
        { class: 'agent-row-hint' },
        'Save your instructions and these notes to a file, then load it in PalimTeX there. Nothing is replaced without asking.',
      ),
      h(
        'div',
        { class: 'agent-notice-actions' },
        h('button', { class: 'button small', onclick: () => this.chooseParts() }, 'Save to a file'),
        h(
          'button',
          { class: 'button small', onclick: () => void this.chooseFile() },
          'Load from a file',
        ),
      ),
      ...(done ? [h('p', { class: 'agent-row-hint', role: 'status' }, done)] : []),
    );
  }

  private attempt(act: () => Promise<unknown>): Promise<boolean> {
    return attempt(this.problem, act);
  }

  private cancel(label = 'Cancel'): HTMLElement {
    const leave = () => {
      void this.attempt(() => Promise.resolve());
      this.start();
    };
    return h('button', { class: 'button quiet small', type: 'button', onclick: leave }, label);
  }

  /** What goes into the file: everything there is, unless the person leaves some out. */
  private chooseParts(): void {
    const memory = this.deps.memory();
    const written = INSTRUCTIONS_FOR.filter((where) => memory?.instructions[where]);
    const notes = memory?.notes.length ?? 0;
    if (written.length === 0 && notes === 0) {
      this.start('There is nothing to save yet.');
      return;
    }
    const boxes = written.map((where) => ({ where, box: tick(true) }));
    const notesBox = tick(notes > 0);
    const save = h('button', { class: 'button small', type: 'submit' }, 'Save');
    const all = [...boxes.map(({ box }) => box), notesBox];
    onChange(all, () => (save.disabled = !all.some((box) => box.checked)));
    this.part.replaceChildren(
      h(
        'form',
        {
          class: 'agent-choose-notes',
          onsubmit: submitted(() =>
            this.attempt(async () => {
              const instructions = boxes.filter(({ box }) => box.checked).map(({ where }) => where);
              const parts = { instructions, notes: notesBox.checked };
              const saved = await this.deps.call('saveMemoryFile', this.deps.paperTitle(), parts);
              if (!saved) return;
              this.start(
                saved.inPaper
                  ? `Saved as ${saved.name}, in the paper’s folder: co-authors who share it can read it.`
                  : `Saved as ${saved.name}.`,
              );
            }),
          ),
        },
        boxes.map(({ where, box }) => choice(box, INSTRUCTIONS_LABELS[where])),
        notes > 0 && choice(notesBox, count(notes, 'note')),
        h('div', { class: 'agent-notice-actions' }, save, this.cancel()),
      ),
    );
    this.element.scrollIntoView({ block: 'nearest' });
  }

  private chooseFile(): Promise<boolean> {
    return this.attempt(async () => {
      const file = await this.deps.call('openMemoryFile');
      if (file) this.chooseFrom(file);
    });
  }

  /** What to load of a file: what is new is ticked, what would replace something here is not. */
  private chooseFrom(file: AgentMemoryFileDto): void {
    const isSame = ({ text, here }: { text: string; here: string }) => text === here;
    const texts = file.instructions
      .filter((one) => !isSame(one))
      .map((one) => ({ ...one, box: tick(!one.here) }));
    const notes = file.notes.flatMap(({ text, alreadyHere }, at) =>
      alreadyHere ? [] : [{ text, at, box: tick(true) }],
    );
    const same = [
      ...file.instructions.filter(isSame).map(({ where }) => INSTRUCTIONS_LABELS[where]),
      ...(notes.length < file.notes.length
        ? [count(file.notes.length - notes.length, 'note')]
        : []),
    ];
    const load = h('button', { class: 'button small', type: 'submit' });
    const all = [...texts, ...notes].map(({ box }) => box);
    onChange(all, () => {
      const replaced = texts.filter(({ here, box }) => here && box.checked).length;
      load.textContent = replaced > 0 ? `Load and replace ${replaced}` : 'Load';
      load.disabled = !all.some((box) => box.checked);
    });
    const saved = new Date(file.savedAt);
    const from = [
      file.title || file.name,
      ...(Number.isNaN(saved.getTime()) ? [] : [dayLabel(saved)]),
    ].join('  ·  ');
    this.part.replaceChildren(
      h(
        'form',
        {
          class: 'agent-choose-notes',
          onsubmit: submitted(() =>
            this.attempt(async () => {
              const chosen = {
                instructions: texts.filter(({ box }) => box.checked).map(({ where }) => where),
                notes: notes.filter(({ box }) => box.checked).map(({ at }) => at),
              };
              await this.deps.call('loadMemoryFile', chosen, this.deps.paperTitle());
              this.start('Loaded.');
            }),
          ),
        },
        h('p', { class: 'muted' }, from),
        texts
          .map(({ where, text, here, box }) => [
            choice(
              box,
              here
                ? `${INSTRUCTIONS_LABELS[where]}: replace what is here`
                : INSTRUCTIONS_LABELS[where],
            ),
            here ? quoted('In the file', text) : quoted('', text),
            here && quoted('Here now', here),
          ])
          .flat(),
        notes.map(({ text, box }) => choice(box, text)),
        same.length > 0 && h('p', { class: 'agent-row-hint' }, `Already here: ${same.join('; ')}.`),
        h(
          'div',
          { class: 'agent-notice-actions' },
          all.length > 0 && load,
          this.cancel(all.length > 0 ? 'Cancel' : 'Close'),
        ),
      ),
    );
    this.element.scrollIntoView({ block: 'start' });
  }
}

const tick = (checked: boolean) => h('input', { type: 'checkbox', checked });

function onChange(boxes: HTMLInputElement[], update: () => void): void {
  for (const box of boxes) box.addEventListener('change', update);
  update();
}

const submitted = (act: () => Promise<unknown>) => (event: Event) => {
  event.preventDefault();
  void act();
};

const choice = (box: HTMLInputElement, label: string) =>
  h('label', { class: 'agent-choice' }, box, h('span', {}, label));

const quoted = (label: string, text: string) =>
  h(
    'div',
    { class: 'agent-file-text' },
    label && h('span', { class: 'agent-row-hint' }, label),
    h('p', { tabIndex: -1 }, text),
  );
