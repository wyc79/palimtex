/**
 * Agents’ Decisions on the Settings page: whether agents may decide on this paper when a person
 * tells them to (`review.delegatedDecisions`), as core reads it for every accept, and in words why
 * it is off when nobody chose that.
 */
import {
  ProjectError,
  type DecisionRule,
  type DelegatedDecisionRule,
  listed,
  readDecisionRule,
  settingsNotMadeAgain,
} from '@palimtex/core';
import type { SettingsAgentDecisions } from './protocol.js';

const OFF_UNTIL_CHOSEN = 'Until you choose, agents decide nothing here.';

/** Why it is off though no person chose that. */
const BY_PALIMTEX: Record<NonNullable<DecisionRule['byPalimtex']>, string> = {
  'made-again': `PalimTeX turned this off by itself: this paper’s settings were lost and had to be made again, and nobody can tell any more what was set here. ${OFF_UNTIL_CHOSEN}`,
  merged: `PalimTeX turned this off by itself: a PalimTeX folder further down was merged into this paper, and its settings did not tell whether agents may decide. ${OFF_UNTIL_CHOSEN} Choosing Allowed turns it back on.`,
};

/** The most of one entry that is shown; its name comes first. */
const ENTRY_LENGTH = 160;
const named = (entries: readonly string[]): string =>
  listed(
    entries.map((it) => (it.length > ENTRY_LENGTH ? `${it.slice(0, ENTRY_LENGTH - 1)}…` : it)),
  );

/** What goes from the file with a choice, said before it is made. */
function whatGoes(entries: readonly string[]): string | undefined {
  if (entries.length === 0) return undefined;
  const [these, they] =
    entries.length === 1 ? ['this entry', 'it turns'] : ['these entries', 'they turn'];
  return `Choosing Allowed removes ${these} from the paper’s settings, because PalimTeX cannot tell whether ${they} agents’ decisions off: ${named(entries)}. Choosing Off removes nothing.`;
}

/** Why it cannot be told from the settings whether agents may decide. */
function whyUnsure({ rule, replaced, others = [] }: DecisionRule): string {
  if (rule === 'older') {
    return `This was off when the settings were last read on this computer, and now they say nothing about it, as an older copy of them does. ${OFF_UNTIL_CHOSEN}`;
  }
  const [is, stays] = others.length === 1 ? ['is', 'It stays'] : ['are', 'They stay'];
  return [
    replaced
      ? `PalimTeX does not know what ${named([replaced])} in this paper’s settings means.`
      : 'PalimTeX cannot tell from this paper’s settings whether agents may decide.',
    OFF_UNTIL_CHOSEN,
    ...(replaced ? ['Your choice takes its place in the file.'] : []),
    ...(others.length > 0
      ? [
          `It may be that ${named(others)} ${is} meant for this. ${stays} in the file whatever you choose.`,
        ]
      : []),
  ].join(' ');
}

/** What the page shows, once the settings themselves can be read. */
export function agentDecisions(projectRoot: string): SettingsAgentDecisions {
  const read = readDecisionRule(projectRoot);
  const { rule, found, inTheWay = [], byPalimtex } = read;
  const isChosen = (rule === 'allowed' || rule === 'off') && found === undefined && !byPalimtex;
  const unasked = byPalimtex ? BY_PALIMTEX[byPalimtex] : whyUnsure(read);
  const why = [isChosen ? undefined : unasked, whatGoes(inTheWay)].filter(Boolean).join(' ');
  return {
    ...(isChosen ? { chosen: rule } : {}),
    ...(why ? { why } : {}),
    ...(inTheWay.length > 0 ? { removes: inTheWay } : {}),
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
