/**
 * Agents’ Decisions on the Settings page: whether agents may decide on this paper when a person
 * tells them to (`review.delegatedDecisions`, and the last choice in the paper's history), as core
 * reads it for every accept, and in words why it is off when nobody chose that.
 */
import {
  ProjectError,
  type DecisionRule,
  type DelegatedDecisionRule,
  describeLastChoice,
  lastDecisionChoice,
  listed,
  readDecisionRule,
  settingsNotMadeAgain,
} from '@palimtex/core';
import type { SettingsAgentDecisions } from './protocol.js';

const OFF_UNTIL_CHOSEN = 'Until you choose, agents decide nothing here.';

/** Why it is off though no person chose that. */
const BY_PALIMTEX: Record<
  NonNullable<DecisionRule['byPalimtex']>,
  (projectRoot: string) => string
> = {
  'made-again': (projectRoot) => {
    const last = lastDecisionChoice(projectRoot);
    const before = last
      ? `. It was ${describeLastChoice(last)} before that.`
      : ', and nobody can tell any more what was set here.';
    return `PalimTeX turned this off by itself: this paper’s settings were lost and had to be made again${before} ${OFF_UNTIL_CHOSEN}`;
  },
  merged: () =>
    `PalimTeX turned this off by itself: a PalimTeX folder further down was merged into this paper, and its settings did not tell whether agents may decide. ${OFF_UNTIL_CHOSEN} Choosing Allowed turns it back on.`,
};

const WHERE_FROM =
  'It can be an older copy, put back by a sync or a backup, or a co-author changed it outside PalimTeX.';

/** Why the history of the paper and its settings do not agree, or leave it open. */
function whatHistorySays({ rule, last, stated }: DecisionRule): string | undefined {
  const said = last ? `This paper was ${describeLastChoice(last)}` : 'Agents are allowed here';
  if (rule === 'off') {
    return `${said}, but its settings file says Off now. ${WHERE_FROM} The stricter of the two holds. ${OFF_UNTIL_CHOSEN}`;
  }
  if (last?.isOverlooked) {
    return `${said}, on a line of its history that could not be read when Allowed was chosen. The line can be read again now, so Off holds. ${OFF_UNTIL_CHOSEN}`;
  }
  if (rule === 'last-off') {
    const away = last?.isAway ? ' (that part of its history is not here now)' : '';
    return `${said}${away}, but its settings file says ${stated ? 'Allowed' : 'nothing about it'}. ${WHERE_FROM} ${OFF_UNTIL_CHOSEN}`;
  }
  if (rule === 'history-away') {
    return `${said}, but a part of this paper’s history is not here, or cannot be read: it has not arrived yet, an older copy of it was put back, or a line in it is damaged. Agents may have been turned off in that part. Until it is here or you choose, agents decide nothing here.`;
  }
  return undefined;
}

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
function whyUnsure(read: DecisionRule): string {
  const { rule, replaced, others = [], last } = read;
  if (rule === 'older') {
    const when = last ? ` (${describeLastChoice(last)})` : '';
    return `This was off when the settings were last read on this computer${when}, and now they say nothing about it, as an older copy of them does. ${OFF_UNTIL_CHOSEN}`;
  }
  const said = whatHistorySays(read);
  if (said) return said;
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
  const read = readDecisionRule(projectRoot, { isToShow: true });
  const { rule, found, inTheWay = [], byPalimtex, last } = read;
  const isChosen =
    (rule === 'allowed' || rule === 'off') && found === undefined && !byPalimtex && !last;
  const unasked = byPalimtex ? BY_PALIMTEX[byPalimtex](projectRoot) : whyUnsure(read);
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
  const { rule } = readDecisionRule(projectRoot, { isToShow: true });
  // In a paper that nobody has reviewed yet there is nothing for agents to decide.
  const isDamaged = error instanceof ProjectError && error.code === 'invalid_config';
  const why = settingsNotMadeAgain(projectRoot) ?? NOT_READ[rule];
  if (!why) return isDamaged ? NOT_READ.damaged : undefined;
  return `${why} Until the settings can be read, PalimTeX lets no agent accept, reject or close anything here, whatever was set.`;
}
