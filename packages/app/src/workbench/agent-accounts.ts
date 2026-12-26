/**
 * The Agent tab's Accounts page: the models in use, who is signed in, and the ways to sign in
 * (an account's page in the browser, or a key). Keys go to the main process, which encrypts
 * them, and are never shown again. Without any, an agent in the Terminal is the other way.
 */
import type {
  AgentAccountDto,
  AgentSignInDto,
  AgentSignInWay,
  AgentStateDto,
} from '../shared/agent.js';
import { helperName, modelName } from './agent-chat.js';
import type { AgentClient } from './agent-view.js';
import { h } from './dom.js';
import { count } from './labels.js';

export interface AccountsPageDeps {
  call: AgentClient;
  chooseModel(): void;
  chooseHelper(): void;
  /** Send to Agent to the Terminal from now on, and show it. */
  useTerminal(): void;
}

export class AccountsPage {
  readonly element = h('div', { class: 'agent-page agent-accounts', tabIndex: -1 });
  private state: AgentStateDto | undefined;
  private first = false;
  /** The way whose key is being typed, and what was typed (a new state keeps it). */
  private typing: { way: string; field: HTMLInputElement; plan?: HTMLSelectElement } | undefined;
  private readonly address = h('input', {
    class: 'field',
    type: 'text',
    placeholder: 'http://localhost…',
    'aria-label': 'The address the browser ended on',
  });
  private problem: { way: string; text: string } | undefined;
  private busy = false;
  /** The less usual providers are shown too. */
  private more = false;
  private drawnFor = '';

  constructor(private readonly deps: AccountsPageDeps) {}

  /** `first`: nobody is signed in yet, so this is the whole tab. */
  show(state: AgentStateDto, first: boolean): void {
    this.state = state;
    this.first = first;
    this.draw();
  }

  private draw(force = false): void {
    const { state } = this;
    if (!state) return;
    const { accounts, signInWays, signIn, waiting, model, helper, models } = state;
    const signature = JSON.stringify([
      accounts,
      signIn,
      waiting.length,
      model,
      helper,
      models.length,
      this.first,
      this.busy,
      this.problem,
      this.typing?.way,
      this.more,
    ]);
    if (!force && signature === this.drawnFor) return; // a key being typed keeps its cursor
    this.drawnFor = signature;
    const plans = signInWays.filter((way) => way.plan);
    const perUse = signInWays.filter((way) => !way.plan && (this.more || !way.more));
    this.element.replaceChildren(
      h(
        'div',
        { class: 'agent-page-head' },
        h('h2', {}, this.first ? 'Sign in to use the agent' : 'Models and accounts'),
        h(
          'p',
          { class: 'muted' },
          'The agent sends what it reads of the paper to the provider you choose.',
        ),
      ),
      ...(this.first && waiting.length > 0
        ? [
            h(
              'p',
              { class: 'agent-page-note' },
              `${count(waiting.length, 'message')} will go out once you are signed in.`,
            ),
          ]
        : []),
      ...(signIn ? [this.underWay(signIn)] : []),
      ...(accounts.length > 0 ? [this.inUse(state), this.signedIn(accounts)] : []),
      this.ways(accounts.length > 0 ? 'Add a plan' : 'With a plan', plans),
      this.ways(
        accounts.length > 0 ? 'Add a provider paid per use' : 'Paid per use',
        perUse,
        this.more
          ? null
          : h(
              'button',
              { class: 'button quiet small agent-more', onclick: () => this.showMore() },
              'More providers',
            ),
      ),
      h(
        'section',
        { class: 'agent-section' },
        h('h3', {}, 'With another agent'),
        h(
          'div',
          { class: 'agent-row' },
          h(
            'div',
            { class: 'agent-row-text' },
            h('span', {}, 'Claude Code, Codex, Antigravity'),
            h('span', { class: 'agent-row-hint' }, 'They work in the Terminal, on your own plan'),
          ),
          h(
            'button',
            { class: 'button small', onclick: () => this.deps.useTerminal() },
            'Use the Terminal',
          ),
        ),
      ),
    );
  }

  private inUse(state: AgentStateDto): HTMLElement {
    const row = (label: string, hint: string, value: string, choose: () => void) =>
      h(
        'div',
        { class: 'agent-row' },
        h(
          'div',
          { class: 'agent-row-text' },
          h('span', {}, label),
          h('span', { class: 'agent-row-hint' }, hint),
        ),
        h('button', { class: 'button small agent-model', onclick: choose }, h('span', {}, value)),
      );
    const helper = helperName(state);
    return h(
      'section',
      { class: 'agent-section' },
      h('h3', {}, 'Models'),
      row('Agent', 'Talks with you and suggests', modelName(state, state.model), () =>
        this.deps.chooseModel(),
      ),
      row(
        'Sub-agents',
        'Read long stretches for it',
        helper[0]!.toUpperCase() + helper.slice(1),
        () => this.deps.chooseHelper(),
      ),
    );
  }

  private signedIn(accounts: readonly AgentAccountDto[]): HTMLElement {
    return h(
      'section',
      { class: 'agent-section' },
      h('h3', {}, 'Signed in'),
      accounts.map((account) =>
        h(
          'div',
          { class: 'agent-row' },
          h(
            'div',
            { class: 'agent-row-text' },
            h('span', {}, account.name),
            account.locked || account.method === 'local' || account.plan
              ? h(
                  'span',
                  { class: 'agent-row-hint' },
                  account.locked
                    ? 'Saved, but PalimTeX could not open it'
                    : (account.plan ?? 'From models.json'),
                )
              : null,
          ),
          account.method === 'local'
            ? null
            : h(
                'button',
                {
                  class: 'button quiet small',
                  onclick: () => void this.deps.call('signOut', account.provider),
                },
                'Sign out',
              ),
        ),
      ),
    );
  }

  private ways(
    title: string,
    ways: readonly AgentSignInWay[],
    after: HTMLElement | null = null,
  ): HTMLElement {
    return h(
      'section',
      { class: 'agent-section' },
      h('h3', {}, title),
      ways.map((way) => {
        const typing = this.typing?.way === way.id ? this.typing : undefined;
        const problem = this.problem?.way === way.id ? this.problem.text : undefined;
        return h(
          'div',
          { class: 'agent-way' },
          h(
            'div',
            { class: 'agent-row' },
            h(
              'div',
              { class: 'agent-row-text' },
              h('span', {}, way.name),
              way.hint ? h('span', { class: 'agent-row-hint' }, way.hint) : null,
            ),
            typing
              ? h(
                  'button',
                  { class: 'button quiet small', onclick: () => this.type(undefined) },
                  'Cancel',
                )
              : h(
                  'button',
                  {
                    class: 'button small',
                    disabled: this.busy,
                    onclick: () => (way.method === 'key' ? this.type(way) : void this.signIn(way)),
                  },
                  way.method === 'key' ? 'Add key' : 'Sign in',
                ),
          ),
          typing ? this.keyForm(way, typing.field, typing.plan) : null,
          problem ? h('p', { class: 'agent-problem' }, problem) : null,
        );
      }),
      after,
    );
  }

  private showMore(): void {
    this.more = true;
    this.draw();
  }

  private keyForm(
    way: AgentSignInWay,
    field: HTMLInputElement,
    plan: HTMLSelectElement | undefined,
  ): HTMLElement {
    return h(
      'form',
      {
        class: 'agent-key',
        onsubmit: (event: Event) => {
          event.preventDefault();
          void this.attempt(way, async () => {
            await this.deps.call('signInWithKey', way.id, field.value, plan?.value);
            field.value = '';
            this.typing = undefined;
          });
        },
      },
      field,
      h('button', { class: 'button primary', type: 'submit', disabled: this.busy }, 'Save'),
      plan
        ? h(
            'label',
            { class: 'agent-plan' },
            h(
              'span',
              { class: 'agent-row-text' },
              h('span', {}, 'Your plan'),
              h('span', { class: 'agent-row-hint' }, 'Only its models are shown'),
            ),
            plan,
          )
        : null,
      way.keyPage
        ? h('a', { href: way.keyPage, target: '_blank', rel: 'noreferrer' }, 'Where to make a key')
        : null,
    );
  }

  private type(way: AgentSignInWay | undefined): void {
    this.problem = undefined;
    this.typing = way && {
      way: way.id,
      field: h('input', {
        class: 'field',
        type: 'password',
        autocomplete: 'off',
        spellcheck: 'false',
        placeholder: 'Paste the key',
        'aria-label': way.name,
      }),
      plan:
        way.plans &&
        h(
          'select',
          {},
          way.plans.map(({ id, name }) => h('option', { value: id }, name)),
        ),
    };
    this.draw();
    this.typing?.field.focus();
  }

  private signIn(way: AgentSignInWay): Promise<void> {
    this.address.value = '';
    return this.attempt(way, () => this.deps.call('signIn', way.id));
  }

  private async attempt(way: AgentSignInWay, signIn: () => Promise<void>): Promise<void> {
    this.problem = undefined;
    this.busy = true;
    this.draw();
    try {
      await signIn();
    } catch (error) {
      this.problem = {
        way: way.id,
        text: error instanceof Error ? error.message : String(error),
      };
    }
    this.busy = false;
    this.draw();
  }

  /** The browser has the person's sign-in page. */
  private underWay(signIn: AgentSignInDto): HTMLElement {
    const { code, url } = signIn;
    return h(
      'div',
      { class: 'agent-card' },
      h('p', {}, `Finish signing in to ${signIn.name} in your browser.`),
      code
        ? h('p', {}, 'Type this code there: ', h('strong', { class: 'agent-code' }, code))
        : null,
      signIn.wantsAddress
        ? h(
            'form',
            {
              class: 'agent-address',
              onsubmit: (event: Event) => {
                event.preventDefault();
                if (this.address.value.trim())
                  void this.deps.call('giveSignInAddress', this.address.value);
              },
            },
            h(
              'p',
              { class: 'agent-row-hint' },
              'If the browser stays on a page that did not load, paste its address here.',
            ),
            this.address,
            h('button', { class: 'button small', type: 'submit' }, 'Go on'),
          )
        : null,
      h(
        'div',
        { class: 'agent-notice-actions' },
        url
          ? h(
              'a',
              { class: 'button small', href: url, target: '_blank', rel: 'noreferrer' },
              'Open the page again',
            )
          : null,
        h(
          'button',
          { class: 'button quiet small', onclick: () => void this.deps.call('cancelSignIn') },
          'Cancel',
        ),
      ),
    );
  }
}
