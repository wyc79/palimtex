/**
 * The skill and the built-in agent agree (0.2 plan). The rules for an agent are written twice, in
 * the palimtex-review skill and in the built-in agent's instructions, and stay two texts. This
 * fails when they depart: a rule in one and not in the other, unless it is listed as belonging to
 * one side only with the reason; a rule whose words changed on one side, until the other side was
 * looked at and the pair confirmed again; and words that belong to no rule, so that a new one
 * cannot come in unseen. The rules are listed in `support/agent-rules.ts`.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { APP_ONLY, IN_BOTH, SKILL_ONLY } from './support/agent-rules.js';

const LIST = 'packages/app/test/support/agent-rules.ts';
const PROMPT = 'packages/app/src/agent/prompt.ts';
const SKILL = 'skills/palimtex-review-skill/palimtex-review';

const read = (file: string) =>
  fs.readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

interface Line {
  file: string;
  number: number;
  text: string;
  /** Every word of the line belongs to a rule; elsewhere only a line that carries a name does. */
  isRule: boolean;
}

/** One side: its lines, and how a name is written at the end of a rule's words. */
interface Side {
  lines: Line[];
  name: RegExp;
}

const linesOf = (file: string, text: string, isRule: (line: string) => boolean): Line[] =>
  text.split('\n').map((line, i) => ({ file, number: i + 1, text: line, isRule: isRule(line) }));

/** The skill: SKILL.md whole, and its other files where they say a rule again. */
function skillSide(files: Record<string, string>): Side {
  const lines = Object.entries(files).flatMap(([file, text]) => {
    // What stands between the two `---` at its top is not for the agent at work.
    const head = /^---\n[\s\S]*?\n---\n/.exec(text)?.[0].split('\n').length ?? 0;
    return linesOf(
      file,
      text,
      (line) => file.endsWith('SKILL.md') && !/^\s*(#.*)?$/.test(line),
    ).map((line) => (line.number < head ? { ...line, isRule: false } : line));
  });
  return { lines, name: /\s*<!-- rule: ([a-z-]+) -->/g };
}

/** The built-in agent: what it and its sub-agents are told, read from the source. */
function appSide(source: string): Side {
  let inside = false;
  const lines = linesOf(PROMPT, source, () => true).flatMap((line) => {
    const start = /^export const [A-Z]+_INSTRUCTIONS = `/.exec(line.text);
    if (start) inside = true;
    if (!inside) return [];
    const text = line.text.slice(start?.[0].length ?? 0);
    if (text.endsWith('`;')) inside = false;
    const words = text.replace(/`;$/, '');
    return [{ ...line, text: words, isRule: !/^\s*(<\/?\w+>)?$/.test(words) }];
  });
  return { lines, name: /\$\{rule\('([a-z-]+)'\)\}/g };
}

interface Rule {
  /** Where its words are first. */
  at: string;
  words: string;
}

/**
 * The rules of one side. A rule's words are those before its name, back to the name before it or
 * the start of the line; a name that stands in several places has the words of all of them.
 */
function rulesOf({ lines, name }: Side): { rules: Map<string, Rule>; nameless: string[] } {
  const rules = new Map<string, Rule>();
  const nameless: string[] = [];
  for (const line of lines) {
    let from = 0;
    for (const match of line.text.matchAll(name)) {
      const rule = rules.get(match[1]!) ?? { at: `${line.file}, line ${line.number}`, words: '' };
      rule.words += ` ${line.text.slice(from, match.index)}`;
      rules.set(match[1]!, rule);
      from = match.index + match[0].length;
    }
    const rest = line.text.slice(from).trim();
    if (rest && (line.isRule || from > 0)) {
      nameless.push(`${line.file}, line ${line.number}: “${rest.slice(0, 60)}”`);
    }
  }
  return { rules, nameless };
}

/** The mark of a rule's words: another one as soon as any of them changes, however they are wrapped. */
const markOf = ({ words }: Rule) =>
  createHash('sha256').update(words.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 8);

interface List {
  inBoth: Record<string, string>;
  skillOnly: Record<string, string>;
  appOnly: Record<string, string>;
}

/** Where the two sides depart from each other or from the list, each with what to do about it. */
function departures(skill: Side, app: Side, { inBoth, skillOnly, appOnly }: List): string[] {
  const [inSkill, inApp] = [rulesOf(skill), rulesOf(app)];
  const found = [...inSkill.nameless, ...inApp.nameless].map(
    (where) =>
      `${where} belongs to no rule. End it with the name of the rule it is part of, or of a new one.`,
  );
  const names = [inSkill.rules, inApp.rules, inBoth, skillOnly, appOnly].flatMap((of) =>
    of instanceof Map ? [...of.keys()] : Object.keys(of),
  );
  for (const name of [...new Set(names)].sort()) {
    const [here, there] = [inSkill.rules.get(name), inApp.rules.get(name)];
    const listed = [inBoth, skillOnly, appOnly].filter((of) => name in of).length;
    if (listed > 1) found.push(`“${name}” is listed twice in ${LIST}.`);
    else if (!here && !there) {
      found.push(`“${name}” is in neither text. Take it off the list in ${LIST}.`);
    } else if (here && there) {
      const marks = `${markOf(here)} ${markOf(there)}`;
      if (inBoth[name] === marks) continue;
      const [was, wasThere] = (inBoth[name] ?? '').split(' ');
      const changed = [
        ...(was === markOf(here) ? [] : [here.at]),
        ...(wasThere === markOf(there) ? [] : [there.at]),
      ];
      const what =
        name in inBoth
          ? `“${name}” changed in ${changed.join(' and in ')}. Look at the same rule in ${changed.length === 2 ? 'both' : changed[0] === here.at ? there.at : here.at}`
          : `“${name}” is in ${here.at} and in ${there.at}, and nobody has confirmed that they agree. Look at both`;
      found.push(
        `${what}, and change what should say the same. Then confirm the pair with this line under IN_BOTH in ${LIST}: '${name}': '${marks}',`,
      );
    } else {
      const [rule, side, other, only] = here
        ? [here, skillOnly, PROMPT, 'SKILL_ONLY']
        : [there!, appOnly, `${SKILL}/SKILL.md`, 'APP_ONLY'];
      if (side[name]?.trim()) continue;
      found.push(
        `“${name}” is in ${rule.at} and not in ${other}. Say it there too, or list it under ${only} in ${LIST} with the reason.`,
      );
    }
  }
  return found;
}

it('the skill and the built-in agent have every rule as last confirmed, or on one side with the reason', () => {
  const files = fs
    .readdirSync(new URL(`../../../${SKILL}`, import.meta.url), {
      recursive: true,
      encoding: 'utf8',
    })
    .map((file) => `${SKILL}/${file.replaceAll('\\', '/')}`)
    .filter((file) => file.endsWith('.md'))
    .sort();
  const skill = skillSide(Object.fromEntries(files.map((file) => [file, read(file)])));
  const list = { inBoth: IN_BOTH, skillOnly: SKILL_ONLY, appOnly: APP_ONLY };
  const found = departures(skill, appSide(read(PROMPT)), list);
  expect(found, found.join('\n')).toEqual([]);
});

describe('what the check of the rules finds (invented texts)', () => {
  const skill = (text: string) => skillSide({ 'a/SKILL.md': text });
  const app = (text: string) =>
    appSide(`const x = 1;\nexport const BASE_INSTRUCTIONS = \`${text}\`;\n`);
  const SAYS = '---\nname: tea\n---\n# Tea\n\n- Warm the pot. <!-- rule: warm-pot -->\n';
  const TOLD = "<tea>\n1. Warm the pot first.${rule('warm-pot')}\n</tea>";
  const none: List = { inBoth: {}, skillOnly: {}, appOnly: {} };
  /** The line a message says to write, as the list has it then. */
  const confirmed = (message: string): Record<string, string> => {
    const [, name, marks] = /'([a-z-]+)': '([0-9a-f]{8} [0-9a-f]{8})',$/.exec(message)!;
    return { [name!]: marks! };
  };
  const [first] = departures(skill(SAYS), app(TOLD), none);
  const agreed: List = { ...none, inBoth: confirmed(first!) };

  it('a pair is confirmed with the one line the check gives', () => {
    expect(first).toContain('“warm-pot” is in a/SKILL.md, line 6 and in');
    expect(departures(skill(SAYS), app(TOLD), agreed)).toEqual([]);
  });

  it('words changed on one side: it names the rule and where the other side is, until the pair is confirmed again', () => {
    const changed = SAYS.replace('Warm the pot.', 'Warm the pot twice.');
    const [said, ...others] = departures(skill(changed), app(TOLD), agreed);
    expect(others).toEqual([]);
    expect(said).toContain(
      `“warm-pot” changed in a/SKILL.md, line 6. Look at the same rule in ${PROMPT}, line 3,`,
    );
    const again = { ...none, inBoth: confirmed(said!) };
    expect(departures(skill(changed), app(TOLD), again)).toEqual([]);

    const told = TOLD.replace('first', 'last');
    expect(departures(skill(SAYS), app(told), agreed)[0]).toContain(
      `“warm-pot” changed in ${PROMPT}, line 3. Look at the same rule in a/SKILL.md, line 6,`,
    );
    expect(departures(skill(changed), app(told), agreed)[0]).toContain(
      'Look at the same rule in both',
    );
    // Lines wrapped in another way say the same.
    expect(departures(skill(SAYS.replace('the pot', 'the  pot')), app(TOLD), agreed)).toEqual([]);
  });

  it('a rule in one and not in the other fails, unless it is listed for that side with a reason', () => {
    const more = `${SAYS}- Ask who takes milk. <!-- rule: ask-milk -->\n`;
    expect(departures(skill(more), app(TOLD), agreed)).toEqual([
      `“ask-milk” is in a/SKILL.md, line 7 and not in ${PROMPT}. Say it there too, or list it under SKILL_ONLY in ${LIST} with the reason.`,
    ]);
    const because = { 'ask-milk': 'The other one has no milk.' };
    expect(departures(skill(more), app(TOLD), { ...agreed, skillOnly: because })).toEqual([]);
    // Without a reason, or listed for the other side, it is not settled.
    for (const list of [
      { ...agreed, skillOnly: { 'ask-milk': ' ' } },
      { ...agreed, appOnly: because },
    ]) {
      expect(departures(skill(more), app(TOLD), list)).toHaveLength(1);
    }
  });

  it('a rule taken out of one side fails, and so does one that is in neither or listed twice', () => {
    expect(departures(skill('# Tea\n'), app(TOLD), agreed)[0]).toContain('and not in');
    expect(departures(skill('# Tea\n'), app(''), agreed)).toEqual([
      `“warm-pot” is in neither text. Take it off the list in ${LIST}.`,
    ]);
    const twice = { ...agreed, appOnly: { 'warm-pot': 'Why not.' } };
    expect(departures(skill(SAYS), app(TOLD), twice)).toEqual([
      `“warm-pot” is listed twice in ${LIST}.`,
    ]);
  });

  it('a rule listed for one side that the other has now too is a pair to confirm', () => {
    const list = { ...none, skillOnly: { 'warm-pot': 'The other one has no pot.' } };
    expect(departures(skill(SAYS), app(TOLD), list)[0]).toContain('nobody has confirmed');
  });

  it('words with no name are found, also after a name and with a name written wrongly', () => {
    const line = (text: string) => departures(skill(`${SAYS}${text}\n`), app(TOLD), agreed);
    for (const text of [
      '- Never boil it twice.',
      '- Never boil it twice. <!-- rule: Boil_Once -->',
      '- Warm the cups. <!-- rule: warm-pot --> Never boil it twice.',
    ]) {
      expect(line(text).join('\n'), text).toMatch(/line 7: “.*” belongs to no rule/);
    }
    expect(departures(skill(SAYS), app(`${TOLD}\nNever boil it twice.`), agreed)).toHaveLength(1);
    // A reference file says more than rules: only a line with a name in it is looked at.
    const files = { 'a/SKILL.md': SAYS, 'a/references/pots.md': 'Pots are round.\n' };
    expect(departures(skillSide(files), app(TOLD), agreed)).toEqual([]);
  });

  it('a rule said in several places has the words of all of them', () => {
    const again = {
      'a/SKILL.md': SAYS,
      'a/more.md': 'Warm it with water. <!-- rule: warm-pot -->\n',
    };
    const [said] = departures(skillSide(again), app(TOLD), agreed);
    expect(said).toContain('“warm-pot” changed in a/SKILL.md, line 6');
    const list = { ...none, inBoth: confirmed(said!) };
    expect(departures(skillSide(again), app(TOLD), list)).toEqual([]);
    again['a/more.md'] = 'Warm it with hot water. <!-- rule: warm-pot -->\n';
    expect(departures(skillSide(again), app(TOLD), list)).toHaveLength(1);
  });
});
