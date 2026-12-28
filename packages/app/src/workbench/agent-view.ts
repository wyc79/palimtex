/**
 * The right panel's Agent tab (KF D60): the conversation with the built-in agent beside the
 * paper. Send to Agent's comments arrive here and go out by themselves; what the agent suggests
 * lands in the paper and in Review. One session goes on over every round until the person starts
 * a new one, and works on while they are in another. Its other pages are Sessions
 * (./agent-sessions.ts), Accounts (./agent-accounts.ts), Skills (./agent-skills.ts) and Memory
 * (./agent-memory.ts).
 */
import type { CommentPicture } from '@palimtex/core/browser';
import type {
  AgentCalls,
  AgentConversationDto,
  AgentItem,
  AgentMissing,
  AgentPassage,
  AgentShown,
  AgentStateDto,
  AgentUnsent,
  AgentWaiting,
} from '../shared/agent.js';
import { listed, messageLine, NO_HELPERS, SAME_MODEL } from '../shared/agent.js';
import { putSaid, sayAloud, showOnButton } from '../shared/dictation-box.js';
import { DICTATE_TITLES } from '../shared/dictation.js';
import { PageFind } from '../shared/find-in-page.js';
import type { MenuItemDto, QuickItemDto } from '../shared/protocol.js';
import { AccountsPage } from './agent-accounts.js';
import { AskCard } from './agent-ask.js';
import {
  allowedLabel,
  askAgainChoices,
  askingSince,
  atWork,
  chatBlocks,
  endedSince,
  helperName,
  lookedLine,
  modelName,
  modelsLabel,
  sessionState,
  typedUpTo,
  workingLine,
  type ChatBlock,
} from './agent-chat.js';
import { MemoryPage } from './agent-memory.js';
import { passageBlock, passageQuestions } from './agent-passage.js';
import { SessionsPage } from './agent-sessions.js';
import { SkillsPage } from './agent-skills.js';
import type { DictationBox } from './dictation.js';
import { h, icon } from './dom.js';
import { count } from './labels.js';
import { withShownNames } from '@palimtex/core/browser';
import { AgentPictures } from './agent-pictures.js';
import { type ShownByNumber, parseInline, renderInline, renderMarkdown } from './markdown.js';
import type { SidePage, ToFind } from './side-panel.js';

/** One of the host's agent calls; what went wrong is the caller's to show. */
export type AgentClient = <K extends keyof AgentCalls>(
  name: K,
  ...args: Parameters<AgentCalls[K]>
) => Promise<Awaited<ReturnType<AgentCalls[K]>>>;

export interface AgentViewDeps {
  call: AgentClient;
  popupMenu(items: MenuItemDto[], x: number, y: number): Promise<string | undefined>;
  /** Choose one of a list by name. */
  pick(placeholder: string, items: QuickItemDto[], accept: (index: number) => void): void;
  /** The other papers opened before. */
  recentPapers(): Promise<{ folder: string; title: string }[]>;
  /** This paper's title. */
  paperTitle(): string;
  /** What the person has in front of them. */
  shown(): AgentShown | undefined;
  showTerminal(): void;
  /** Dictate was pressed beside the message box, which is spoken into. */
  dictate(): void;
  /** Open Settings at its Agent section. */
  openSettings(): void;
  /** Working or not, or something to look at. */
  changed(): void;
  error(message: string): void;
}

type Page = 'chat' | 'sessions' | 'accounts' | 'skills' | 'memory';

/** Things to ask of any paper, for a first session. */
const STARTERS = [
  'Do the numbers in the abstract, text and tables agree?',
  'Which claims still need a citation?',
  'Where could the introduction be shorter?',
];
/** Other sessions named above the conversation; the rest are on the Sessions page. */
const OTHERS_SHOWN = 3;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class AgentView implements SidePage {
  readonly body: HTMLDivElement;
  private state: AgentStateDto | undefined;
  private page: Page = 'chat';
  private shown = false;
  private asked = false;
  /** A run ended or asked something while the person was looking at something else. */
  unseen = false;

  private readonly head = h('div', { class: 'agent-head' });
  private readonly note = h('div', { class: 'agent-note' });
  private readonly others = h('div', { class: 'rows agent-others' });
  private readonly scroll = h('div', { class: 'agent-scroll', role: 'log', tabIndex: -1 });
  private readonly thread = h('div', { class: 'agent-thread' });
  private readonly foot = h('div', { class: 'agent-foot' });
  private readonly waitingList = h('div', { class: 'agent-waiting' });
  private readonly composer: HTMLFormElement;
  private readonly input: HTMLTextAreaElement;
  private readonly models: HTMLButtonElement;
  private readonly allowed: HTMLButtonElement;
  private readonly stop: HTMLButtonElement;
  private readonly send: HTMLButtonElement;
  private readonly dictate: HTMLButtonElement;
  /** The words the next message asks about, in the message box. */
  private passage: AgentPassage | undefined;
  private readonly attached = h('div', { class: 'agent-attached hidden' });
  /** The pictures the next message takes along, and those of the conversation. */
  private readonly pictures: AgentPictures;
  /** The cursor goes to the message box once it is drawn: the tab can be opened for the first time. */
  private toWrite = false;
  /** Why nothing is sent now, and what solves it, in place of the box to write in. */
  private readonly missing = h('div', { class: 'agent-missing' });
  private readonly sessions: SessionsPage;
  private readonly accounts: AccountsPage;
  private readonly skills: SkillsPage;
  private readonly memory: MemoryPage;
  private readonly opened = new Set<string>();
  private asks = new Map<string, AskCard>();
  private drawn = new Map<string, { signature: string; element: HTMLElement }>();
  private drawing: number | undefined;
  private following = true;
  /** Answers that just came, typed out from when they came (KF D114). */
  private readonly typing = new Map<string, number>();
  private typingFrame: number | undefined;

  constructor(private readonly deps: AgentViewDeps) {
    this.input = h('textarea', {
      class: 'agent-input',
      rows: 1,
      placeholder: 'Ask, or say what to change',
      'aria-label': 'Message to the agent',
      oninput: () => {
        this.fitInput();
        this.keepUnsent();
      },
      onkeydown: (event: KeyboardEvent) => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        this.submit();
      },
    });
    this.pictures = new AgentPictures(deps.call, this.input, () => this.keepUnsent());
    this.models = h('button', {
      class: 'button quiet small agent-models',
      type: 'button',
      title: 'Choose the agent’s model, and the one its sub-agents use',
      onclick: () => void this.modelsMenu(),
    });
    this.allowed = h('button', {
      class: 'button quiet small agent-models agent-allowed',
      type: 'button',
      title: 'What the agent runs without asking in this paper; press to have it ask again',
      onclick: () => void this.allowedMenu(),
    });
    this.stop = h(
      'button',
      { class: 'button small', type: 'button', onclick: () => this.run('stop') },
      'Stop',
    );
    this.send = h('button', { class: 'button primary small', type: 'submit' }, 'Send');
    this.dictate = h(
      'button',
      {
        class: 'button quiet small agent-dictate',
        type: 'button',
        title: 'Say what you would write here',
        dataset: { action: 'dictate' },
        onclick: () => {
          this.input.focus();
          deps.dictate();
        },
      },
      'Dictate',
    );
    this.composer = h(
      'form',
      {
        class: 'agent-composer',
        onsubmit: (event: Event) => {
          event.preventDefault();
          this.submit();
        },
      },
      this.attached,
      this.input,
      this.pictures.tray.element,
      h(
        'div',
        { class: 'agent-composer-row' },
        this.models,
        this.pictures.tray.button,
        this.dictate,
        h('span', { class: 'agent-head-space' }),
        this.stop,
        this.send,
      ),
    );
    this.pictures.tray.takeFrom(this.composer);
    this.foot.append(this.waitingList, this.allowed, this.composer, this.missing);
    this.scroll.append(this.thread);
    this.scroll.addEventListener('scroll', () => {
      const { scrollHeight, scrollTop, clientHeight } = this.scroll;
      this.following = scrollHeight - scrollTop - clientHeight < 32;
    });
    // A narrower panel wraps the words anew: the end stays in sight, and the box fits its text.
    new ResizeObserver(() => {
      this.fitInput();
      this.keepAtEnd();
    }).observe(this.scroll);
    this.sessions = new SessionsPage({
      call: deps.call,
      open: (id) => this.openSession(id),
      openSettings: deps.openSettings,
      error: (error) => deps.error(errorText(error)),
    });
    this.accounts = new AccountsPage({
      call: deps.call,
      chooseModel: () => this.chooseModel(),
      chooseHelper: () => this.chooseHelper(),
      useTerminal: () => void this.useTerminal(),
    });
    this.skills = new SkillsPage(deps.call);
    this.memory = new MemoryPage(deps);
    this.body = h(
      'div',
      { class: 'side-body agent', dataset: { part: 'auxbar' } },
      this.head,
      this.note,
      this.others,
      this.scroll,
      this.sessions.element,
      this.accounts.element,
      this.skills.element,
      this.memory.element,
      this.foot,
    );
    this.draw();
  }

  /** Everything the tab needs is on it: nothing in the panel's header. */
  toolbar(): HTMLElement[] {
    return [];
  }

  setShown(shown: boolean, focus: boolean): void {
    this.shown = shown;
    if (!shown) return;
    if (!this.asked) {
      this.asked = true;
      this.readState();
    }
    if (this.unseen) {
      this.unseen = false;
      this.deps.changed();
    }
    this.draw();
    if (focus) this.focus();
  }

  private readState(): void {
    this.deps.call('state').then(
      (state) => this.setState(state),
      (error: unknown) => this.deps.error(errorText(error)),
    );
  }

  focus(): void {
    if (this.page === 'chat' && !this.composer.classList.contains('hidden')) this.input.focus();
  }

  /** The message box as one speaks into it. */
  readonly box: DictationBox = {
    isInSight: () => this.input.getClientRects().length > 0,
    show: (shown) => {
      showOnButton(this.dictate, shown);
      sayAloud(document, shown === 'off' ? '' : DICTATE_TITLES[shown]);
    },
    put: (said, heard) => {
      this.box.show('off');
      return Promise.resolve(putSaid(this.input, said, heard));
    },
  };

  /** ⌘F: the conversation, or the page shown in its place. */
  find(): ToFind {
    // Nor in the message being written: its words, its pictures and the passage it asks about.
    const lookIn = {
      page: this.body,
      skip: 'button:not(.row), .agent-attached, .palimtex-pictures',
    };
    return { key: 'agent', findIn: (tell) => new PageFind(window, lookIn, tell) };
  }

  /** Any session, in view or not. */
  get running(): boolean {
    return this.state !== undefined && atWork(this.state).length > 0;
  }

  // ---------------------------------------------------------------------------------------------
  // What the host tells

  setState(state: AgentStateDto): void {
    const news = endedSince(this.state, state) || askingSince(this.state, state);
    this.asked = true;
    if (state.conversation.id !== this.state?.conversation.id) this.following = true;
    const isFirst = this.state === undefined;
    this.state = state;
    if (isFirst) this.takeUp(state.unsent);
    if (this.page === 'sessions') this.sessions.show(state);
    if (news && !this.shown) this.unseen = true;
    this.deps.changed();
    this.draw();
  }

  setItem(conversation: string, item: AgentItem): void {
    // Another session is coming into view, and its state brings this item with it.
    if (this.state?.conversation.id !== conversation) return;
    const items = this.state.items;
    const at = items.findIndex((candidate) => candidate.id === item.id);
    if (at < 0) items.push(item);
    else items[at] = item;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (at < 0 && item.kind === 'agent' && !still) this.typing.set(item.id, performance.now());
    this.draw();
  }

  memoryChanged(): void {
    if (this.page === 'memory') void this.memory.read();
    if (this.page === 'skills') void this.skills.read();
  }

  // ---------------------------------------------------------------------------------------------
  // Doing things

  /** A call nobody waits for; what went wrong is shown. */
  private run<K extends keyof AgentCalls>(name: K, ...args: Parameters<AgentCalls[K]>): void {
    this.deps.call(name, ...args).catch((error: unknown) => this.deps.error(errorText(error)));
  }

  private submit(): void {
    this.pictures.tray.whenReady(() => {
      const text = this.input.value.trim();
      if (!text && this.pictures.added.length === 0) return;
      this.input.value = '';
      this.fitInput();
      this.ask(text);
    });
  }

  /** What is in the message box now, when anything is. */
  private get unsent(): AgentUnsent | undefined {
    const text = this.input.value;
    const { added: pictures } = this.pictures;
    if (!text.trim() && !this.passage && pictures.length === 0) return undefined;
    return {
      text,
      ...(this.passage ? { passage: this.passage } : {}),
      ...(pictures.length > 0 ? { pictures } : {}),
    };
  }

  /**
   * What is written and not sent outlives the window (KF D184). Not before what was kept last is
   * known: it would be written over.
   */
  private keepUnsent(): void {
    if (this.state) this.run('keepUnsent', this.unsent);
  }

  /** What was in the box when the window was closed, before what Ask has put there since. */
  private takeUp(kept: AgentUnsent | undefined): void {
    if (kept) {
      this.input.value = [kept.text, this.input.value].filter(Boolean).join('\n');
      this.pictures.addAll(kept.pictures ?? []);
      if (!this.passage) this.setPassage(kept.passage);
      this.fitInput();
    }
    if (this.unsent) this.keepUnsent();
  }

  private ask(text: string): void {
    const { passage } = this;
    const pictures = this.pictures.take();
    this.following = true;
    this.setPassage(undefined);
    this.keepUnsent();
    const shown = this.deps.shown();
    if (pictures.length > 0) this.run('send', text, shown, passage, pictures);
    else this.run('send', text, shown, ...(passage ? [passage] : []));
  }

  /**
   * Ask on a selection: the words go with what the person writes next, or with the question they
   * pick; `question` and `pictures` are what they had written and added beside the words already.
   */
  attach(passage: AgentPassage, question?: string, pictures: readonly CommentPicture[] = []): void {
    this.setPassage(passage);
    this.pictures.addAll(pictures);
    if (question) this.input.value = [this.input.value, question].filter(Boolean).join('\n');
    this.keepUnsent();
    this.toWrite = true;
    this.open('chat');
  }

  private setPassage(passage: AgentPassage | undefined): void {
    this.passage = passage;
    this.attached.classList.toggle('hidden', !passage);
    this.attached.replaceChildren(
      ...(passage
        ? [
            passageBlock(passage, () => {
              this.setPassage(undefined);
              this.keepUnsent();
              this.focus();
            }),
            passageQuestions((question) => this.pictures.tray.whenReady(() => this.ask(question))),
          ]
        : []),
    );
    this.draw();
  }

  newSession(): void {
    this.open('chat');
    this.run('newConversation');
    this.input.focus();
  }

  open(page: Page): void {
    this.page = page;
    if (page === 'memory') void this.memory.read();
    if (page === 'skills') void this.skills.read();
    if (page === 'sessions' && this.state) this.sessions.show(this.state);
    this.draw();
    this.focus();
  }

  private openSession(id: string): void {
    this.open('chat');
    if (id !== this.state?.conversation.id) this.run('openConversation', id);
  }

  private async useTerminal(): Promise<void> {
    this.open('chat');
    await this.deps
      .call('setSendTo', 'terminal')
      .catch((error: unknown) => this.deps.error(errorText(error)));
    this.deps.showTerminal();
  }

  private async modelsMenu(): Promise<void> {
    if (!this.state) return;
    const chosen = await this.menu(this.models, [
      { id: 'model', label: `Model: ${modelName(this.state, this.state.model)}…` },
      { id: 'helper', label: `Sub-agents: ${helperName(this.state)}…` },
      { type: 'separator' },
      { id: 'accounts', label: 'Accounts…' },
    ]);
    if (chosen === 'model') this.chooseModel();
    else if (chosen === 'helper') this.chooseHelper();
    else if (chosen === 'accounts') this.open('accounts');
  }

  /** What runs without asking, taken back here. */
  private async allowedMenu(): Promise<void> {
    if (!this.state) return;
    const choices = askAgainChoices(this.state.allowedRuns);
    const items = choices.map(({ label }, index) => ({ id: String(index), label }));
    const chosen = await this.menu(this.allowed, items);
    if (chosen !== undefined) this.run('askAgain', choices[Number(chosen)]?.id);
  }

  private menu(button: HTMLElement, items: MenuItemDto[]): Promise<string | undefined> {
    const { left, bottom } = button.getBoundingClientRect();
    return this.deps.popupMenu(items, left, bottom + 4);
  }

  private chooseModel(): void {
    this.pickModel('The agent’s model', [], this.state?.model, (id) => this.run('setModel', id));
  }

  private chooseHelper(): void {
    this.pickModel(
      'The sub-agents’ model: they read long stretches for the agent',
      [
        { id: SAME_MODEL, label: 'Same model as the agent' },
        { id: NO_HELPERS, label: 'No sub-agents' },
      ],
      this.state?.helper,
      (id) => this.run('setHelper', id),
    );
  }

  private pickModel(
    placeholder: string,
    first: { id: string; label: string }[],
    now: string | undefined,
    accept: (id: string) => void,
  ): void {
    const entries: { id?: string; item: QuickItemDto }[] = first.map(({ id, label }) => ({
      id,
      item: { label, description: id === now ? 'In use' : undefined },
    }));
    let provider: string | undefined;
    for (const model of this.state?.models ?? []) {
      if (model.provider !== provider) {
        provider = model.provider;
        entries.push({ item: { label: model.providerName, separator: true } });
      }
      entries.push({
        id: model.id,
        item: { label: model.name, description: model.id === now ? 'In use' : undefined },
      });
    }
    this.deps.pick(
      placeholder,
      entries.map(({ item }) => item),
      (index) => {
        const id = entries[index]?.id;
        if (id) accept(id);
      },
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Drawing

  private draw(): void {
    this.drawing ??= requestAnimationFrame(() => {
      this.drawing = undefined;
      this.drawNow();
    });
  }

  private drawNow(): void {
    const { state } = this;
    const signedOut = state?.missing?.why === 'signedOut';
    // Nobody signed in and nothing to read: signing in is all there is to do here.
    const first = signedOut && state.items.length === 0 && this.page === 'chat' && !this.unsent;
    const page = first ? 'accounts' : this.page;
    this.drawHead(page, first);
    this.drawNote(page);
    this.drawOthers(page);
    this.scroll.classList.toggle('hidden', page !== 'chat');
    this.foot.classList.toggle('hidden', page !== 'chat' || !state || Boolean(state.problem));
    this.accounts.element.classList.toggle('hidden', page !== 'accounts');
    this.skills.element.classList.toggle('hidden', page !== 'skills');
    this.memory.element.classList.toggle('hidden', page !== 'memory');
    this.sessions.element.classList.toggle('hidden', page !== 'sessions');
    if (page === 'accounts' && state) this.accounts.show(state, first);
    if (page === 'chat') {
      this.drawThread();
      this.drawFoot();
      if (state && this.toWrite) {
        this.toWrite = false;
        this.fitInput();
        this.focus();
      }
    }
  }

  private drawHead(page: Page, first: boolean): void {
    if (page !== 'chat' && !first) {
      this.head.replaceChildren(
        h(
          'button',
          { class: 'button quiet small', onclick: () => this.open('chat') },
          icon('arrowLeft'),
          'Back to the session',
        ),
      );
      return;
    }
    const conversation = this.state?.conversation;
    const title = h(
      'button',
      {
        class: 'button quiet small agent-session',
        title: 'All sessions, and how Send to Agent uses them',
        onclick: () => this.open('sessions'),
      },
      h('span', {}, conversation?.title ?? 'New session'),
      icon('chevronDown'),
    );
    const started = (this.state?.items.length ?? 0) > 0;
    this.head.replaceChildren(
      ...(this.state ? [title] : []),
      h('span', { class: 'agent-head-space' }),
      h(
        'button',
        {
          class: 'button quiet small',
          title: 'Instructions for particular jobs that the agent can use',
          onclick: () => this.open('skills'),
        },
        'Skills',
      ),
      h(
        'button',
        {
          class: 'button quiet small',
          title: 'Your instructions, and what the agent remembers about this paper',
          onclick: () => this.open('memory'),
        },
        'Memory',
      ),
      ...(started
        ? [
            h(
              'button',
              {
                class: 'button quiet small',
                title: 'Start an empty session; this one is kept, and goes on if it is working',
                'aria-label': 'New session',
                onclick: () => this.newSession(),
              },
              'New',
            ),
          ]
        : []),
    );
  }

  /** Where Send to Agent goes, when it is not here. */
  private drawNote(page: Page): void {
    const elsewhere = this.state?.sendTo === 'terminal' && (page === 'chat' || page === 'accounts');
    this.note.classList.toggle('hidden', !elsewhere);
    if (!elsewhere) return;
    this.note.replaceChildren(
      h('span', {}, 'Send to Agent goes to the Terminal'),
      h(
        'button',
        { class: 'button small', onclick: () => this.run('setSendTo', 'chat') },
        'Send here instead',
      ),
    );
  }

  /** What the other sessions are at, so that one out of view is not forgotten. */
  private drawOthers(page: Page): void {
    const others = page === 'chat' ? (this.state?.others ?? []) : [];
    this.others.classList.toggle('hidden', others.length === 0);
    const row = (
      text: string,
      state: AgentConversationDto['state'],
      detail: string,
      go: () => void,
    ) =>
      h(
        'button',
        { class: `row agent-other ${state ?? ''}`, title: text, onclick: go },
        h('span', { class: 'row-label' }, text),
        h('span', { class: 'row-detail' }, detail),
      );
    const more = others.length - OTHERS_SHOWN;
    this.others.replaceChildren(
      ...others
        .slice(0, OTHERS_SHOWN)
        .map((other) =>
          row(other.title ?? 'New session', other.state, sessionState(other) ?? '', () =>
            this.openSession(other.id),
          ),
        ),
      ...(more > 0
        ? [row(`${count(more, 'more session')}`, undefined, '', () => this.open('sessions'))]
        : []),
    );
  }

  private drawThread(): void {
    const { state } = this;
    if (!state) {
      this.thread.replaceChildren();
      return;
    }
    if (state.problem) {
      this.thread.replaceChildren(
        h(
          'div',
          { class: 'agent-notice error' },
          h('p', {}, state.problem),
          h(
            'div',
            { class: 'agent-notice-actions' },
            h(
              'button',
              {
                class: 'button small',
                onclick: () => void this.deps.call('state').then((next) => this.setState(next)),
              },
              'Try again',
            ),
          ),
        ),
      );
      return;
    }
    if (state.items.length === 0 && !state.running) {
      this.drawn.clear();
      this.thread.replaceChildren(this.empty());
      return;
    }
    const blocks = chatBlocks(this.typedOut(state.items));
    const drawn = new Map<string, { signature: string; element: HTMLElement }>();
    const asks = new Map<string, AskCard>();
    const elements = blocks.map((block, index) => {
      if (block.kind === 'item' && block.item.kind === 'ask') {
        const { item } = block;
        const card =
          this.asks.get(item.id) ??
          new AskCard(
            (yes, always) => this.run('answer', item.id, yes, always),
            this.showItem,
            (button, items) => this.menu(button, items),
          );
        card.show(item, state.shown);
        asks.set(item.id, card);
        return card.element;
      }
      const last = index === blocks.length - 1 && !state.running;
      const signature = JSON.stringify([block, last, this.opened.has(block.key), state.shown]);
      const before = this.drawn.get(block.key);
      const kept =
        before?.signature === signature
          ? before
          : { signature, element: this.drawBlock(block, last) };
      drawn.set(block.key, kept);
      return kept.element;
    });
    this.drawn = drawn;
    this.asks = asks;
    const working = workingLine(state);
    const wanted = [
      ...elements,
      ...(working ? [h('div', { class: 'agent-working' }, h('span', {}, working))] : []),
    ];
    // Elements that stay are left alone, so words being selected stay selected.
    for (const [index, element] of wanted.entries()) {
      const there = this.thread.children[index];
      if (there !== element) this.thread.insertBefore(element, there ?? null);
    }
    while (this.thread.children.length > wanted.length) this.thread.lastElementChild!.remove();
    this.keepAtEnd();
  }

  /** The items as they are shown now: an answer that just came, as far as it is typed out. */
  private typedOut(items: readonly AgentItem[]): readonly AgentItem[] {
    if (this.typing.size === 0) return items;
    const now = performance.now();
    const shown = items.map((item): AgentItem => {
      const since = this.typing.get(item.id);
      if (since === undefined || item.kind !== 'agent') return item;
      const upTo = typedUpTo(item.text, now - since);
      if (upTo < item.text.length) {
        return { id: item.id, at: item.at, kind: 'agent', text: item.text.slice(0, upTo) };
      }
      this.typing.delete(item.id);
      return item;
    });
    if (this.typing.size > 0) {
      this.typingFrame ??= requestAnimationFrame(() => {
        this.typingFrame = undefined;
        this.draw();
      });
    }
    return shown;
  }

  private keepAtEnd(): void {
    if (this.following) this.scroll.scrollTop = this.scroll.scrollHeight;
  }

  private empty(): HTMLElement {
    return h(
      'div',
      { class: 'agent-empty' },
      h(
        'p',
        {},
        'Ask anything about the paper, or comment on it and choose Send to Agent. The agent answers with suggestions, which you accept or reject.',
      ),
      h(
        'div',
        { class: 'rows' },
        // Not while nobody is there to answer them.
        (this.state?.missing ? [] : STARTERS).map((text) =>
          h(
            'button',
            {
              class: 'row agent-starter',
              onclick: () => {
                this.input.value = text;
                this.fitInput();
                this.keepUnsent();
                this.input.focus();
              },
            },
            h('span', {}, text),
          ),
        ),
      ),
    );
  }

  private get names(): ShownByNumber {
    return this.state?.shown ?? {};
  }

  /** A line with what it names of the review as people read it. */
  private said(text: string): string {
    return withShownNames(text, this.names);
  }

  private readonly showItem = (id: string): void => {
    this.deps.call('showItem', id).then(
      (found) => {
        if (!found) this.deps.error(`${this.said(id)} is not in this paper’s review.`);
      },
      (error: unknown) => this.deps.error(errorText(error)),
    );
  };

  private drawBlock(block: ChatBlock, last: boolean): HTMLElement {
    if (block.kind === 'looked') return this.drawLooked(block);
    const { item } = block;
    switch (item.kind) {
      case 'ask':
        throw new Error('A question has a card of its own.');
      case 'person':
        return h(
          'div',
          { class: 'agent-person' },
          item.passage ? passageBlock(item.passage) : null,
          item.text,
          item.pictures ? this.pictures.row(item.pictures) : null,
        );
      case 'agent':
        return h(
          'div',
          { class: 'agent-says' },
          renderMarkdown(item.text, this.showItem, this.names, new Set(item.notInReview)),
          item.notInReview?.length
            ? h(
                'p',
                { class: 'agent-says-note' },
                `${listed(item.notInReview)} ${item.notInReview.length === 1 ? 'is' : 'are'} not in the review.`,
              )
            : null,
        );
      case 'step':
        return h(
          'div',
          { class: `agent-step ${item.tool} ${item.state}` },
          h('span', {}, renderInline(parseInline(item.text), this.showItem, this.names)),
          item.detail ? h('span', { class: 'agent-step-detail' }, this.said(item.detail)) : null,
        );
      case 'notice':
        return h(
          'div',
          { class: `agent-notice ${item.tone}` },
          h('p', {}, this.said(item.text)),
          // Only the newest can still be acted on.
          last && item.action
            ? h(
                'div',
                { class: 'agent-notice-actions' },
                item.action === 'signIn'
                  ? h(
                      'button',
                      { class: 'button small', onclick: () => this.open('accounts') },
                      'Sign in again',
                    )
                  : h(
                      'button',
                      { class: 'button small', onclick: () => this.run('send', 'Continue.') },
                      item.tone === 'error' ? 'Try again' : 'Continue',
                    ),
              )
            : null,
        );
    }
  }

  private drawLooked({ key, steps }: Extract<ChatBlock, { kind: 'looked' }>): HTMLElement {
    const running = steps.some((step) => step.state === 'running');
    const details = steps.length > 1 || steps.some((step) => step.detail);
    const open = details && this.opened.has(key);
    const line = h(
      'button',
      {
        class: `agent-looked${running ? ' running' : ''}`,
        disabled: !details,
        ...(details ? { 'aria-expanded': String(open) } : {}),
        onclick: () => {
          if (open) this.opened.delete(key);
          else this.opened.add(key);
          this.draw();
        },
      },
      h('span', {}, this.said(lookedLine(steps))),
      details ? icon('chevronRight') : null,
    );
    return h(
      'div',
      { class: 'agent-looked-group' },
      line,
      open
        ? h(
            'div',
            { class: 'agent-looked-steps' },
            steps.map((step) =>
              h(
                'div',
                { class: `agent-looked-step ${step.state}` },
                this.said(step.text),
                step.detail
                  ? h('span', { class: 'agent-step-detail' }, this.said(step.detail))
                  : null,
              ),
            ),
          )
        : null,
    );
  }

  private drawFoot(): void {
    const { state } = this;
    if (!state) return;
    const { missing } = state;
    this.composer.classList.toggle('hidden', missing !== undefined);
    this.missing.classList.toggle('hidden', missing === undefined);
    if (missing) this.drawMissing(missing);
    else if (this.attached.parentElement !== this.composer) this.composer.prepend(this.attached);
    this.models.replaceChildren(h('span', {}, modelsLabel(state)), icon('chevronDown'));
    const allowed = allowedLabel(state.allowedRuns);
    this.allowed.classList.toggle('hidden', !allowed || missing !== undefined);
    this.allowed.replaceChildren(h('span', {}, allowed ?? ''), icon('chevronDown'));
    this.stop.classList.toggle('hidden', !state.running);
    this.waitingList.classList.toggle('hidden', state.waiting.length === 0);
    this.waitingList.replaceChildren(
      ...state.waiting.map((entry, index) =>
        this.drawWaiting(entry, index === 0 && !state.running && !missing),
      ),
    );
  }

  /** What was sent does not wait without a word (KF D106). */
  private drawMissing({ why, text, how }: AgentMissing): void {
    const accounts = (label: string, primary: boolean) =>
      h(
        'button',
        {
          class: primary ? 'button primary small' : 'button small',
          onclick: () => this.open('accounts'),
        },
        label,
      );
    this.missing.replaceChildren(
      this.attached,
      ...this.drawKept(why),
      h('p', {}, text),
      ...(how ? [h('p', { class: 'muted' }, how)] : []),
      h(
        'div',
        { class: 'agent-missing-buttons' },
        ...(why === 'locked'
          ? [
              h(
                'button',
                { class: 'button primary small', onclick: () => this.readState() },
                'Try again',
              ),
              accounts('Accounts', false),
            ]
          : [accounts(why === 'signedOut' ? 'Set up an agent' : 'Accounts', true)]),
      ),
    );
  }

  /** What was written before anybody could take it: where it is, and what to do (KF D184). */
  private drawKept(why: AgentMissing['why']): HTMLElement[] {
    const text = this.input.value.trim();
    const { added } = this.pictures;
    if (!text && added.length === 0) return [];
    const next =
      why === 'signedOut'
        ? 'Set up an agent: then it is in the message box here, ready to send.'
        : 'Once the agent can take it, it is in the message box here, ready to send.';
    const remove = () => {
      this.input.value = '';
      this.pictures.take();
      this.keepUnsent();
      this.draw();
    };
    return [
      h(
        'div',
        { class: 'agent-passage agent-kept' },
        h(
          'div',
          { class: 'agent-passage-head' },
          h('span', { class: 'agent-passage-section' }, 'Your message, not sent yet'),
          h(
            'button',
            {
              class: 'button quiet small',
              type: 'button',
              title: 'Throw this message away',
              onclick: remove,
            },
            'Remove',
          ),
        ),
        text ? h('div', { class: 'agent-kept-words' }, text) : null,
        added.length > 0 ? this.pictures.row(added) : null,
        h(
          'div',
          { class: 'agent-passage-line' },
          `It is kept here, also when you quit PalimTeX. ${next}`,
        ),
      ),
    ];
  }

  private drawWaiting(entry: AgentWaiting, canSend: boolean): HTMLElement {
    const line = messageLine(entry.text, entry.passage);
    return h(
      'div',
      { class: 'agent-waiting-row' },
      h('span', { class: 'agent-waiting-text', title: line }, `Next: ${line}`),
      h(
        'button',
        {
          class: 'button quiet small',
          title: entry.request
            ? 'Not to the agent: it is next to send in Review again'
            : 'Do not send this to the agent',
          onclick: () => this.run('takeBack', entry.id),
        },
        'Take back',
      ),
      canSend
        ? h('button', { class: 'button small', onclick: () => this.run('sendWaiting') }, 'Send now')
        : null,
    );
  }

  private fitInput(): void {
    this.input.style.height = 'auto';
    this.input.style.height = `${Math.min(this.input.scrollHeight, 200)}px`;
  }
}
