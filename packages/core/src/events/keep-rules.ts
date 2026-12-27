import * as fs from 'node:fs';
import * as path from 'node:path';
import { computerName, fileAboutFolder, machineDataDir } from '../util/this-computer.js';
import {
  type EventActor,
  type EventLogRead,
  type PalimtexEvent,
  readEvents,
  transact,
} from './index.js';
import { type KeepRules, type SeenRules } from './memory.js';
import { hasLostLines } from './damaged-lines.js';
import { type WasRead, saidGaps, whatWasRead } from './seen.js';
import { writeNote } from './writer.js';
// Called only at run time, so this import cycle is safe.
import {
  type PalimtexConfig,
  ProjectError,
  checkpointSettings,
  readProjectConfig,
} from '../project/index.js';
import { EXIT_CODES } from '../index.js';

/**
 * The rules for what a paper keeps, as people set them: each change is an entry of the history,
 * beside the settings file, which is replaced in place and does not say whether it is an older copy
 * (KF D151, built as the choice on agents' decisions is: `decision-choices.ts`). Settings that keep
 * less than what was last set are in doubt: what keeps more holds, rule by rule, until a person says
 * otherwise (`../pdf/cleanup-checks.ts` says it).
 *
 * What was last set is the same on every computer: a change counts until somebody who had read that
 * very entry set the rule again, and of two made apart the one that keeps more. Nobody has read one
 * on a line that could not be read then, which their own entry says (`without`, KF D154). This
 * computer also remembers it in PalimTeX's own folder, which no older copy of `palimtex/` brings
 * back, with rules that were only found (set before the history had them, or by hand).
 */

export const KEEP_RULES_SET = 'settings.keep_rules_set';

export type RuleName = keyof KeepRules;
type RuleValue = KeepRules[RuleName];

export const RULE_NAMES = [
  'recentBuilds',
  'dailyCanonicalDays',
  'dailyTextVersionDays',
  'cleanup',
  'automaticKept',
] as const satisfies readonly RuleName[];

/** A rule as an entry set it. */
interface RuleChoice {
  value: RuleValue;
  at: string;
  /** Whoever set it; undefined where PalimTeX copied it from the editor's settings. */
  by?: string;
  hash: string;
}

/** A rule as it was last seen in force, and the entry that had set it last by then, if one had. */
interface SeenRule {
  value: RuleValue;
  choice?: Pick<RuleChoice, 'hash'> & Partial<RuleChoice>;
}

/** What was last set of a rule, or found set; `at` and `by` where an entry says so. */
export interface LastSet {
  value: RuleValue;
  at?: string;
  by?: string;
  /** The entry is in no file of the history now. */
  awayHash?: string;
  /** Another can have been set since: a line of the history cannot be read. */
  isUnsure?: true;
}

/** A rule by which the settings keep less than what was last set. */
export interface LowerRule {
  rule: RuleName;
  now: RuleValue;
  last: LastSet;
}

export type LastRules = Partial<Record<RuleName, LastSet>>;

export const keepRulesOf = (config: PalimtexConfig): KeepRules => {
  const { recentBuilds, dailyCanonicalDays, dailyTextVersionDays, cleanup } = config.retention!;
  const { automaticKept } = checkpointSettings(config);
  return { recentBuilds, dailyCanonicalDays, dailyTextVersionDays, cleanup, automaticKept };
};

const isValue = (rule: RuleName, value: unknown): value is RuleValue =>
  rule === 'cleanup'
    ? value === 'automatic' || value === 'manual'
    : Number.isInteger(value) && Number(value) >= 0;

/** Whether a rule of this value lets more stay than one of that. */
const keepsMore = (a: RuleValue, b: RuleValue): boolean =>
  typeof a === 'number' && typeof b === 'number' ? a > b : a === 'manual' && b !== 'manual';

const isChange = ({ type, origin }: PalimtexEvent): boolean =>
  // Merging an inner folder has raised the rules here itself, where that one kept more.
  type === KEEP_RULES_SET && !origin;

const rulesIn = ({ payload }: PalimtexEvent): Partial<Record<RuleName, unknown>> =>
  typeof payload.rules === 'object' && payload.rules !== null ? payload.rules : {};

/** The entries whose place one takes, though the history did not have them where it was written. */
const inPlaceOf = ({ payload }: PalimtexEvent): readonly unknown[] =>
  Array.isArray(payload.inPlaceOf) ? payload.inPlaceOf : [];

type Log = Pick<EventLogRead, 'events' | 'files'>;

/** What the history says was last set of each rule. */
function chosenIn({ events, files }: Log): Partial<Record<RuleName, RuleChoice>> {
  const changes = events.filter(isChange);
  const readings = new Map<PalimtexEvent, WasRead>();
  const hadRead = (entry: PalimtexEvent, other: PalimtexEvent): boolean => {
    let reading = readings.get(entry);
    if (!reading) readings.set(entry, (reading = whatWasRead(files, entry)));
    return inPlaceOf(entry).includes(other.hash) || reading.entry(other);
  };
  const chosen: Partial<Record<RuleName, RuleChoice>> = {};
  for (const rule of RULE_NAMES) {
    const of = changes.filter((entry) => isValue(rule, rulesIn(entry)[rule]));
    // Most often the next one had read it, so that is asked first.
    const stand = of.filter(
      (entry, at) =>
        ![...of.slice(at + 1), ...of.slice(0, at)].some((other) => hadRead(other, entry)),
    );
    const [first, ...others] = stand.reverse();
    if (!first) continue;
    const value = (entry: PalimtexEvent) => rulesIn(entry)[rule] as RuleValue;
    const last = others.reduce((a, b) => (keepsMore(value(b), value(a)) ? b : a), first);
    const { actor, at, hash } = last;
    const by = actor.kind === 'agent' ? `${actor.name} (agent)` : actor.name;
    chosen[rule] = { value: value(last), at, hash, ...(actor.kind === 'system' ? {} : { by }) };
  }
  return chosen;
}

/** What this computer remembers of a folder's paper, in PalimTeX's own folder. */
interface RulesNote {
  schemaVersion: number;
  /** The paper it is of, by its settings: another one can be in this folder since. */
  projectId?: string;
  rules: Partial<Record<RuleName, SeenRule>>;
}

const SCHEMA = 1;

/** Undefined on a computer without a folder of its own, as in a sandbox. */
const notePath = (root: string): string | undefined =>
  computerName() === undefined ? undefined : fileAboutFolder(root, 'keep-rules', '.json');

function noteOf(root: string, projectId: string | undefined): RulesNote['rules'] {
  const file = notePath(root);
  if (!file) return {};
  try {
    const note = JSON.parse(fs.readFileSync(file, 'utf8')) as RulesNote;
    const isOther = projectId && note.projectId && note.projectId !== projectId;
    if (note.schemaVersion !== SCHEMA || isOther) return {};
    return Object.fromEntries(
      RULE_NAMES.flatMap((rule) => {
        const seen = note.rules[rule];
        return seen && isValue(rule, seen.value) ? [[rule, seen]] : [];
      }),
    );
  } catch {
    return {};
  }
}

/** The rules in the paper's own notes for cleanups (`memory.ts`), which go with its folder. */
const asSeen = (rule: RuleName, { rules, rulesSetBy }: SeenRules): SeenRule | undefined => {
  const value = rules?.[rule];
  const hash = rulesSetBy?.[rule];
  if (!isValue(rule, value)) return undefined;
  return { value, ...(hash ? { choice: { hash } } : {}) };
};

/** What tells of the rules besides the history: which paper it is, and the paper's own notes. */
interface Beside {
  projectId?: string;
  memory?: SeenRules;
}

/**
 * What was last set of each rule, or found set, by the history (`log`; undefined: it cannot be read
 * now), this computer's note and the paper's. What a note has holds where nothing was set since: its
 * entry is the last one there is, or is in no file of the history now, as with an older copy of it.
 */
export function lastKeepRules(
  root: string,
  log: Log | undefined,
  { projectId, memory }: Beside,
): LastRules {
  const chosen = log ? chosenIn(log) : {};
  const changes = log?.events.filter(isChange) ?? [];
  const known = new Set<unknown>(changes.flatMap((entry) => [entry.hash, ...inPlaceOf(entry)]));
  const isUnsure = log !== undefined && hasLostLines(log.files);
  // Without any entry it is a new paper, whatever was in this folder before.
  const note = log?.events.length === 0 && !isUnsure ? {} : noteOf(root, projectId);
  const last: LastRules = {};
  for (const rule of RULE_NAMES) {
    const set = chosen[rule];
    const found: LastSet[] = set ? [{ value: set.value, at: set.at, by: set.by }] : [];
    for (const seen of [note[rule], memory && asSeen(rule, memory)]) {
      if (!seen) continue;
      const { value, choice } = seen;
      const isAway = choice !== undefined && !known.has(choice.hash);
      if (!isAway && choice?.hash !== set?.hash) continue;
      const isAsSet = choice?.at !== undefined && choice.value === value;
      found.push({
        value,
        ...(isAsSet ? { at: choice.at, by: choice.by } : {}),
        ...(isAway ? { awayHash: choice.hash } : {}),
      });
    }
    const [first, ...others] = found;
    if (!first) continue;
    const most = others.reduce((a, b) => (keepsMore(b.value, a.value) ? b : a), first);
    last[rule] = { ...most, ...(isUnsure ? { isUnsure } : {}) };
  }
  return last;
}

/** The rules by which the settings keep less than what was last set. */
export const lowerRules = (now: KeepRules, last: LastRules): LowerRule[] =>
  RULE_NAMES.flatMap((rule) => {
    const set = last[rule];
    return set && keepsMore(set.value, now[rule]) ? [{ rule, now: now[rule], last: set }] : [];
  });

/** The rules that hold: the settings', but what was last set where they keep less. */
export function rulesInForce(now: KeepRules, lower: readonly LowerRule[]): KeepRules {
  return { ...now, ...Object.fromEntries(lower.map(({ rule, last }) => [rule, last.value])) };
}

/** Whether this computer noted that the paper kept more, without reading the history. */
export function wasSeenToKeepMore(root: string, config: PalimtexConfig, rule: RuleName): boolean {
  const seen = noteOf(root, config.projectId)[rule];
  return seen !== undefined && keepsMore(seen.value, keepRulesOf(config)[rule]);
}

/** The rules noted as they are now; those in doubt stay noted as they were set. */
function seenNow(log: Log, now: KeepRules, last: LastRules): RulesNote['rules'] {
  const lower = new Set(lowerRules(now, last).map(({ rule }) => rule));
  const chosen = chosenIn(log);
  return Object.fromEntries(
    RULE_NAMES.filter((rule) => !lower.has(rule)).map((rule) => {
      const choice = chosen[rule];
      return [rule, { value: now[rule], ...(choice ? { choice } : {}) }];
    }),
  );
}

function changeNote(root: string, projectId: string | undefined, rules: RulesNote['rules']): void {
  const file = notePath(root);
  if (!file) return;
  const before = noteOf(root, projectId);
  const next = { ...before, ...rules };
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  const note: RulesNote = {
    schemaVersion: SCHEMA,
    ...(projectId ? { projectId } : {}),
    rules: next,
  };
  writeNote(file, note);
}

/**
 * Note the rules as they are now, set or found: here, and in the paper's own notes (`remember`
 * changes those). Not one that is in doubt: what was last set of it stays noted.
 */
export function noteKeepRules(
  root: string,
  log: Log,
  config: PalimtexConfig,
  remember: (change: (memory: SeenRules) => void) => void,
): void {
  const now = keepRulesOf(config);
  const { projectId } = config;
  remember((memory) => {
    const seen = seenNow(log, now, lastKeepRules(root, log, { projectId, memory }));
    changeNote(root, projectId, seen);
    memory.rules = { ...memory.rules };
    memory.rulesSetBy = { ...memory.rulesSetBy };
    for (const [rule, { value, choice }] of Object.entries(seen) as Array<[RuleName, SeenRule]>) {
      Object.assign(memory.rules, { [rule]: value });
      if (choice) memory.rulesSetBy[rule] = choice.hash;
      else delete memory.rulesSetBy[rule];
    }
    if (Object.keys(memory.rulesSetBy).length === 0) delete memory.rulesSetBy;
  });
}

/** By folder: the entries that are known to be in this computer's note. */
const noted = new Map<string, string>();

/**
 * Remember what was last set in a history that was just read, whoever read it, for whatever: this
 * computer knows of it from then on, also when an older copy of the folder comes back. Writes only
 * in its own folder, never throws, and costs nothing in a paper whose rules nobody changed.
 */
export function rememberKeepRules(root: string, log: Log): void {
  if (!log.events.some(isChange)) return;
  try {
    const chosen = chosenIn(log);
    const at = `${path.resolve(root)}\n${machineDataDir()}`;
    const said = RULE_NAMES.map((rule) => chosen[rule]?.hash ?? '').join(' ');
    if (noted.get(at) === said) return;
    let projectId: string | undefined;
    try {
      projectId = readProjectConfig(root)?.projectId;
    } catch {
      // Damaged just now: it holds for whichever paper is here.
    }
    const known = new Set(log.events.filter(isChange).flatMap((e) => [e.hash, ...inPlaceOf(e)]));
    const note = noteOf(root, projectId);
    const rules: RulesNote['rules'] = {};
    for (const rule of RULE_NAMES) {
      const [choice, seen] = [chosen[rule], note[rule]];
      if (!choice || seen?.choice?.hash === choice.hash) continue;
      const isAway = seen?.choice !== undefined && !known.has(seen.choice.hash);
      if (isAway && keepsMore(seen.value, choice.value)) continue;
      rules[rule] = { value: choice.value, choice };
    }
    changeNote(root, projectId, rules);
    noted.set(at, said);
  } catch {
    // Remembered the next time.
  }
}

/**
 * Write a change of the rules into the history, before the settings are changed: kept from writing
 * those, it keeps more or asks again. `settles`: the rules this is a word about, each written where
 * it changes, or where less than what was last set is taken as it is.
 */
export function recordKeepRules(
  root: string,
  actor: EventActor,
  { now, next }: { now: KeepRules; next: KeepRules },
  settles: readonly RuleName[],
  beside: Beside,
): void {
  const last = lastKeepRules(root, readEvents(root), beside);
  const isLess = (rule: RuleName, rules: KeepRules) =>
    last[rule] !== undefined && keepsMore(last[rule].value, rules[rule]);
  const changed = settles.filter((rule) => now[rule] !== next[rule] || isLess(rule, next));
  if (changed.length === 0) return;
  if (actor.kind === 'agent' && changed.some((rule) => isLess(rule, now) && isLess(rule, next))) {
    throw new ProjectError(
      'people_only',
      'The settings of this paper keep less than what was last set here, and only a person can say that this is right. Nothing was changed.',
      [],
      EXIT_CODES.VALIDATION,
    );
  }
  const away = changed.flatMap((rule) => last[rule]?.awayHash ?? []);
  transact(root, actor, () => {
    const without = saidGaps(readEvents(root).files);
    const payload = {
      rules: Object.fromEntries(changed.map((rule) => [rule, next[rule]])),
      // They were told of it, though the history does not have it here.
      ...(away.length > 0 ? { inPlaceOf: [...new Set(away)] } : {}),
      ...(without.length > 0 ? { without } : {}),
    };
    return [{ type: KEEP_RULES_SET, payload }];
  });
}
