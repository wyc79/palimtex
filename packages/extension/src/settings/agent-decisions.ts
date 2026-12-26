/**
 * Agents’ Decisions on the Settings page: whether agents may decide on this paper when a person
 * tells them to (`review.delegatedDecisions`), as core reads it for every accept, and in words why
 * it is off when nobody chose that.
 */
import {
  ProjectError,
  type DelegatedDecisionRule,
  readDecisionRule,
  settingsNotMadeAgain,
} from '@palimtex/core';
import type { SettingsAgentDecisions } from './protocol.js';

const OFF_UNTIL_CHOSEN = 'Until you choose, agents decide nothing here.';

/** What the page shows, once the settings themselves can be read. */
export function agentDecisions(projectRoot: string): SettingsAgentDecisions {
  const { rule, found, madeAgain } = readDecisionRule(projectRoot);
  if (madeAgain) {
    return {
      why: `PalimTeX turned this off by itself: this paper’s settings were lost and had to be made again, and nobody can tell any more what was set here. ${OFF_UNTIL_CHOSEN}`,
    };
  }
  if (rule === 'allowed' || rule === 'off') return { chosen: rule };
  return {
    why:
      rule === 'older'
        ? `This was off when the settings were last read on this computer, and now they say nothing about it, as an older copy of them does. ${OFF_UNTIL_CHOSEN}`
        : `PalimTeX does not know what ${found ?? 'the word for this'} in this paper’s settings means. ${OFF_UNTIL_CHOSEN} Your choice takes its place in the file.`,
  };
}

const PUT_BACK = 'from the earlier versions your shared folder keeps, a backup or Git.';

/** What keeps the settings from being read, and what a person can do. */
const NOT_READ: Partial<Record<DelegatedDecisionRule, string>> = {
  unreadable:
    'This paper’s settings (palimtex/config.json) cannot be opened just now. The file may still be on its way from another computer, or you may not be allowed to open it.',
  damaged: `This paper’s settings (palimtex/config.json) are damaged or cut short. Put a whole copy of the file back, ${PUT_BACK}`,
  gone: `This paper’s settings (palimtex/config.json) are gone, and PalimTeX could not make new ones by itself. Put the file back, ${PUT_BACK}`,
};

/** Why the page has no settings to show, in words; undefined when `error` is about something else. */
export function whyNotRead(projectRoot: string, error: unknown): string | undefined {
  const { rule } = readDecisionRule(projectRoot);
  // In a paper that nobody has reviewed yet there is nothing for agents to decide.
  const isDamaged = error instanceof ProjectError && error.code === 'invalid_config';
  const why = settingsNotMadeAgain(projectRoot) ?? NOT_READ[rule];
  if (!why) return isDamaged ? NOT_READ.damaged : undefined;
  return `${why} Until the settings can be read, PalimTeX lets no agent accept, reject or close anything here, whatever was set.`;
}
