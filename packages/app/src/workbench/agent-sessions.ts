/**
 * The Agent tab's Sessions page: every session with the agent on this paper, to open or delete,
 * and where Send to Agent goes, which Settings decide. Several can be at work at once; each says where it is.
 */
import type { AgentConversationDto, AgentStateDto } from '../shared/agent.js';
import { sendsTo, sessionLine } from './agent-chat.js';
import type { AgentClient } from './agent-view.js';
import { h } from './dom.js';

export interface SessionsPageDeps {
  call: AgentClient;
  /** Bring a session into view. */
  open(id: string): void;
  /** Open Settings at its Agent section. */
  openSettings(): void;
  error(error: unknown): void;
}

export class SessionsPage {
  readonly element = h('div', { class: 'agent-page agent-sessions', tabIndex: -1 });
  private state: AgentStateDto | undefined;
  private sessions: readonly AgentConversationDto[] | undefined;
  private asking = 0;
  /** The session to be deleted once the person says so again. */
  private deleting: string | undefined;

  constructor(private readonly deps: SessionsPageDeps) {}

  show(state: AgentStateDto): void {
    this.state = state;
    void this.read();
  }

  private async read(): Promise<void> {
    const asking = ++this.asking;
    try {
      const sessions = await this.deps.call('conversations');
      if (asking !== this.asking) return; // asked again since
      this.sessions = sessions;
      this.draw();
    } catch (error) {
      this.deps.error(error);
    }
  }

  private draw(): void {
    const { state, sessions } = this;
    if (!state || !sessions) return;
    this.element.replaceChildren(
      h(
        'div',
        { class: 'agent-page-head' },
        h('h2', {}, 'Sessions'),
        h('p', { class: 'muted' }, 'A session goes on working while you are in another one.'),
      ),
      h(
        'section',
        { class: 'agent-section' },
        sessions.length > 0
          ? sessions.map((session) =>
              session.id === this.deleting ? this.askAgain(session) : this.row(session, state),
            )
          : h('p', { class: 'muted' }, 'None yet.'),
      ),
      h(
        'section',
        { class: 'agent-section' },
        h('h3', {}, 'Send to Agent'),
        h('p', { class: 'muted' }, sendsTo(state)),
        h(
          'button',
          { class: 'button quiet small', onclick: () => this.deps.openSettings() },
          'Change in Settings',
        ),
      ),
    );
  }

  private row(session: AgentConversationDto, state: AgentStateDto): HTMLElement {
    const here = session.id === state.conversation.id;
    return h(
      'div',
      { class: 'agent-row' },
      h(
        'button',
        {
          class: 'agent-row-text agent-open-session',
          title: session.title,
          ...(here ? { 'aria-current': 'true' } : {}),
          onclick: () => this.deps.open(session.id),
        },
        h('span', {}, session.title ?? ''),
        h('span', { class: `agent-row-hint ${session.state ?? ''}` }, sessionLine(session, here)),
      ),
      h(
        'button',
        {
          class: 'button quiet small',
          'aria-label': `Delete ${session.title}`,
          onclick: () => this.ask(session.id),
        },
        'Delete',
      ),
    );
  }

  private askAgain(session: AgentConversationDto): HTMLElement {
    return h(
      'div',
      { class: 'agent-row' },
      h(
        'div',
        { class: 'agent-row-text' },
        h('span', {}, 'Delete this session?'),
        h(
          'span',
          { class: 'agent-row-hint' },
          session.state === 'working'
            ? 'It stops. Its suggestions stay in Review.'
            : 'Its suggestions stay in Review.',
        ),
      ),
      h(
        'div',
        { class: 'agent-row-buttons' },
        h('button', { class: 'button quiet small', onclick: () => this.ask(undefined) }, 'Keep'),
        h(
          'button',
          { class: 'button small', onclick: () => void this.remove(session.id) },
          'Delete',
        ),
      ),
    );
  }

  private ask(id: string | undefined): void {
    this.deleting = id;
    this.draw();
  }

  private async remove(id: string): Promise<void> {
    this.deleting = undefined;
    // Gone at once; one at work takes a moment to stop.
    this.sessions = this.sessions?.filter((session) => session.id !== id);
    this.draw();
    try {
      await this.deps.call('deleteConversation', id);
    } catch (error) {
      this.deps.error(error);
    }
    await this.read();
  }
}
