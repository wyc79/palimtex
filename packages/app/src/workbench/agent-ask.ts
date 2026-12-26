/**
 * What the agent asks the person in the chat before it does it (KF D81, D82): the exact command
 * or the skill, what comes with it, and yes or no. Once answered it becomes one line of the
 * conversation that opens. Kept as one element while a command writes, so that its Stop can be
 * pressed.
 */
import type { AgentAlways } from '../shared/agent.js';
import type { MenuItemDto } from '../shared/protocol.js';
import { alwaysChoices, askTitle, diffLines, type AgentAsk } from './agent-chat.js';
import { h, icon } from './dom.js';
import { withShownNames } from '@palimtex/core/browser';
import { type ShownByNumber, parseInline, renderInline } from './markdown.js';

const LABELS: Record<AgentAsk['what'], { yes: string; no: string; hint: string }> = {
  run: {
    yes: 'Run',
    no: 'Don’t run',
    hint: 'It runs as if you typed it in the Terminal. Figures and text of the paper it changes wait in Review.',
  },
  skill: {
    yes: 'Install',
    no: 'Don’t install',
    hint: 'The agent reads it when a job fits. You are still asked before it runs anything.',
  },
};

export class AskCard {
  readonly element = h('div', { class: 'agent-ask' });
  private shown: AgentAsk | undefined;
  /** What the things it names are called on screen. */
  private names: ShownByNumber = {};
  private open = false;
  private readonly output = h('pre', {});

  constructor(
    private readonly answer: (yes: boolean, always?: AgentAlways) => void,
    private readonly showItem: (id: string) => void,
    /** A menu under a button; the id of what was chosen. */
    private readonly menu: (
      button: HTMLElement,
      items: MenuItemDto[],
    ) => Promise<string | undefined>,
  ) {}

  show(item: AgentAsk, names: ShownByNumber): void {
    const isRenamed = JSON.stringify(names) !== JSON.stringify(this.names);
    const before = isRenamed ? undefined : this.shown;
    this.shown = item;
    this.names = names;
    if (item.output !== before?.output) {
      const first = !before?.output;
      this.output.textContent = item.output ?? '';
      if (!first && item.state === before?.state) return;
    } else if (before === item) return;
    this.draw(item);
  }

  private draw(item: AgentAsk): void {
    const settled = item.state !== 'asking' && item.state !== 'running';
    this.element.className = `agent-ask ${item.state}${settled ? '' : ' agent-card'}`;
    this.element.replaceChildren(...(settled ? this.line(item) : this.card(item)));
  }

  /** While it waits for the person, or goes on. */
  private card(item: AgentAsk): Node[] {
    const { yes, no, hint } = LABELS[item.what];
    const asking = item.state === 'asking';
    return [
      h('p', { class: 'agent-ask-title' }, askTitle(item)),
      // A skill describes itself at length for the agent: its name first, the start of the rest.
      ...(item.what === 'skill'
        ? [this.subject(item), h('p', { class: 'agent-ask-about' }, item.why)]
        : [h('p', {}, item.why), this.subject(item)]),
      ...this.parts(item),
      ...(item.output ? [this.outputPart()] : []),
      h(
        'div',
        { class: 'agent-notice-actions' },
        ...(asking
          ? [
              h('button', { class: 'button primary small', onclick: () => this.answer(true) }, yes),
              item.what === 'run' ? this.always(item) : null,
              h('button', { class: 'button quiet small', onclick: () => this.answer(false) }, no),
            ]
          : [h('button', { class: 'button small', onclick: () => this.answer(false) }, 'Stop')]),
      ),
      ...(asking ? [h('p', { class: 'agent-row-hint' }, hint)] : []),
    ];
  }

  /** Yes, and for the next ones too. */
  private always(item: AgentAsk): HTMLElement {
    const choices = alwaysChoices(item);
    const button = h(
      'button',
      {
        class: 'button small',
        title: 'Run it, and choose what runs without asking from now on',
        onclick: () =>
          void this.menu(button, choices).then((id) => {
            const chosen = choices.find((choice) => choice.id === id);
            if (chosen) this.answer(true, chosen.id);
          }),
      },
      'Always run…',
    );
    return button;
  }

  /** Afterwards: what was done and what came of it, with everything else a press away. */
  private line(item: AgentAsk): Node[] {
    return [
      h(
        'button',
        {
          class: 'agent-looked',
          'aria-expanded': String(this.open),
          onclick: () => {
            this.open = !this.open;
            this.draw(item);
          },
        },
        h('span', { class: 'agent-ask-line' }, `${askTitle(item)}: `, h('code', {}, item.subject)),
        icon('chevronRight'),
      ),
      ...(item.result
        ? [
            h(
              'p',
              { class: 'agent-ask-result' },
              renderInline(parseInline(item.result), this.showItem, this.names),
            ),
          ]
        : []),
      ...(this.open
        ? [
            h(
              'div',
              { class: 'agent-ask-more' },
              h('p', {}, item.why),
              this.subject(item),
              ...this.parts(item),
              ...(item.output ? [this.outputPart()] : []),
            ),
          ]
        : []),
    ];
  }

  private subject({ what, subject, where, replaces }: AgentAsk): HTMLElement {
    const run = what === 'run';
    return h(
      'div',
      { class: 'agent-ask-subject' },
      h('pre', {}, subject),
      run && !where ? null : h('span', { class: 'agent-row-hint' }, run ? `in ${where}` : where),
      replaces
        ? h('span', { class: 'agent-row-hint' }, 'It takes the place of the one you have.')
        : null,
    );
  }

  private parts(item: AgentAsk): HTMLElement[] {
    return item.parts.map(({ title, detail, text, diff }) =>
      h(
        'details',
        { class: 'agent-ask-part' },
        h(
          'summary',
          {},
          icon('chevronRight'),
          h('span', {}, diff ? `Changes ${title} first` : title),
          detail ? h('span', { class: 'agent-request' }, withShownNames(detail, this.names)) : null,
        ),
        diff
          ? h(
              'div',
              { class: 'agent-diff', tabIndex: -1 },
              diffLines(text).map((line) => h('div', { class: line.kind }, line.text || '\u00a0')),
            )
          : h('pre', { tabIndex: -1 }, text),
      ),
    );
  }

  /** Its end stays in sight as it grows. */
  private outputPart(): HTMLElement {
    return h('div', { class: 'agent-ask-output', tabIndex: -1 }, this.output);
  }
}
