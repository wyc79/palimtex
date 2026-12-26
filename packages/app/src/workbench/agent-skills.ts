/**
 * The Agent tab's Skills page (KF D82): the skills on this computer and in the paper's folder,
 * each turned on or off, and installing one from a link or a folder.
 */
import type { AgentFoundSkill, AgentSkillDto } from '../shared/agent.js';
import { attempt } from './agent-memory-file.js';
import type { AgentClient } from './agent-view.js';
import { h } from './dom.js';
import { count } from './labels.js';

const GROUPS: readonly { from: AgentSkillDto['from']; title: string; hint?: string }[] = [
  { from: 'here', title: 'Installed here' },
  { from: 'paper', title: 'In this paper’s folder' },
  {
    from: 'computer',
    title: 'From other agents on this computer',
    hint: 'Read where they are, never changed.',
  },
];

export class SkillsPage {
  readonly element = h('div', { class: 'agent-page agent-skills', tabIndex: -1 });
  private readonly problem = h('p', { class: 'agent-problem hidden' });
  private readonly done = h('p', { class: 'agent-row-hint hidden', role: 'status' });
  private readonly link: HTMLInputElement;
  private readonly look: HTMLButtonElement;
  private readonly found = h('div', { class: 'agent-section' });
  private readonly list = h('div', { class: 'agent-skill-groups' });
  private skills: readonly AgentSkillDto[] = [];
  /** The one to be removed once the person says so again. */
  private removing: string | undefined;

  constructor(private readonly call: AgentClient) {
    this.link = h('input', {
      class: 'field',
      type: 'text',
      placeholder: 'GitHub or skills.sh link',
      'aria-label': 'Link to a skill',
    });
    this.look = h('button', { class: 'button', type: 'submit' }, 'Look');
    this.element.append(
      h(
        'div',
        { class: 'agent-page-head' },
        h('h2', {}, 'Skills'),
        h(
          'p',
          { class: 'muted' },
          'Instructions for particular jobs, such as writing an abstract or drawing figures. The agent reads one that is on when a job fits it.',
        ),
      ),
      h(
        'section',
        { class: 'agent-section' },
        h('h3', {}, 'Install'),
        h(
          'form',
          {
            class: 'agent-add-note',
            onsubmit: (event: Event) => {
              event.preventDefault();
              void this.lookAt(this.link.value.trim());
            },
          },
          this.link,
          this.look,
        ),
        this.problem,
        this.done,
        this.found,
        h(
          'button',
          { class: 'button quiet small agent-more', onclick: () => void this.fromFolder() },
          'Install from a folder…',
        ),
      ),
      this.list,
    );
  }

  async read(): Promise<void> {
    await this.attempt(async () => {
      this.skills = await this.call('skills');
      this.draw();
    });
  }

  private attempt(act: () => Promise<unknown>): Promise<boolean> {
    return attempt(this.problem, act);
  }

  private say(done: string): void {
    this.done.textContent = done;
    this.done.classList.toggle('hidden', !done);
  }

  private async lookAt(link: string): Promise<void> {
    if (!link) return;
    this.say('');
    this.found.replaceChildren();
    this.look.disabled = true;
    this.look.textContent = 'Looking…';
    await this.attempt(async () => {
      const found = await this.call('findSkills', link);
      this.found.replaceChildren(...found.map((skill) => this.offer(skill)));
    });
    this.look.disabled = false;
    this.look.textContent = 'Look';
  }

  private offer({ name, description, files, replaces }: AgentFoundSkill): HTMLElement {
    return h(
      'div',
      { class: 'agent-skill' },
      h(
        'div',
        { class: 'agent-row-text' },
        h('span', {}, name),
        h('span', { class: 'agent-row-hint agent-skill-about', title: description }, description),
        h(
          'span',
          { class: 'agent-row-hint', title: files.join('\n') },
          replaces
            ? `${count(files.length, 'file')}. You have one of this name.`
            : count(files.length, 'file'),
        ),
      ),
      h(
        'button',
        {
          class: 'button small',
          'aria-label': `${replaces ? 'Replace' : 'Install'} ${name}`,
          onclick: () =>
            void this.attempt(async () => {
              await this.call('installSkill', name);
              this.installed(name);
            }),
        },
        replaces ? 'Replace' : 'Install',
      ),
    );
  }

  private async fromFolder(): Promise<void> {
    await this.attempt(async () => {
      const name = await this.call('installSkillFolder');
      if (name) this.installed(name);
    });
  }

  private installed(name: string): void {
    this.found.replaceChildren();
    this.link.value = '';
    this.say(`${name} is installed and on, for every paper.`);
    void this.read();
  }

  private draw(): void {
    this.list.replaceChildren(
      ...GROUPS.flatMap(({ from, title, hint }) => {
        const skills = this.skills.filter((skill) => skill.from === from);
        if (skills.length === 0) return [];
        return [
          h(
            'section',
            { class: 'agent-section' },
            h('h3', {}, title),
            hint ? h('p', { class: 'agent-row-hint' }, hint) : null,
            skills.map((skill) => this.row(skill)),
          ),
        ];
      }),
    );
  }

  private row(skill: AgentSkillDto): HTMLElement {
    const { id, name, description, from, place, on } = skill;
    return h(
      'div',
      { class: 'agent-skill' },
      h(
        'label',
        { class: 'agent-choice' },
        h('input', {
          type: 'checkbox',
          checked: on,
          onchange: () =>
            void this.attempt(async () => {
              await this.call('useSkill', id, !on);
              await this.read();
            }),
        }),
        h(
          'span',
          { class: 'agent-row-text' },
          h('span', {}, name),
          h('span', { class: 'agent-row-hint agent-skill-about', title: description }, description),
          h('span', { class: 'agent-row-hint agent-skill-place', title: place }, place),
        ),
      ),
      from !== 'here'
        ? null
        : id === this.removing
          ? h(
              'div',
              { class: 'agent-row-buttons' },
              h(
                'button',
                { class: 'button quiet small', onclick: () => this.ask(undefined) },
                'Keep',
              ),
              h('button', { class: 'button small', onclick: () => this.remove(id) }, 'Remove'),
            )
          : h(
              'button',
              {
                class: 'button quiet small',
                'aria-label': `Remove ${name}`,
                onclick: () => this.ask(id),
              },
              'Remove',
            ),
    );
  }

  private ask(id: string | undefined): void {
    this.removing = id;
    this.draw();
  }

  private remove(id: string): void {
    this.removing = undefined;
    void this.attempt(async () => {
      await this.call('removeSkill', id);
      await this.read();
    });
  }
}
