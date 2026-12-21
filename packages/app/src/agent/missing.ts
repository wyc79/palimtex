/**
 * Why the agent cannot take anything now, in the words the person is told (KF D106): asked before
 * a send is recorded, and shown in the Agent tab while something waits.
 */
import type { AgentMissing, AgentStateDto } from '../shared/agent.js';

export function agentMissing(
  state: Pick<AgentStateDto, 'accounts' | 'model' | 'problem'>,
  /** What else to do about sign-ins the system will not open. */
  signInStoreHint = '',
): AgentMissing | undefined {
  if (state.problem) return { why: 'failed', text: state.problem };
  if (state.model) return undefined;
  if (state.accounts.length === 0) {
    return {
      why: 'signedOut',
      text: 'No agent is set up yet.',
      how: 'Sign in to one in the Agent tab, or let Claude Code, Codex or Antigravity answer in the Terminal.',
    };
  }
  const locked = state.accounts.filter((account) => account.locked).map(({ name }) => name);
  if (locked.length > 0) {
    const one = locked.length === 1;
    const how = `${one ? 'It is' : 'They are'} still saved. Quit PalimTeX and open it again.`;
    return {
      why: 'locked',
      text: `PalimTeX could not open your saved ${one ? 'sign-in' : 'sign-ins'} (${locked.join(', ')}).`,
      how: [how, signInStoreHint].filter(Boolean).join(' '),
    };
  }
  return {
    why: 'noModel',
    text: 'None of your accounts has a model the agent can use.',
    how: 'Add another account in the Agent tab.',
  };
}
