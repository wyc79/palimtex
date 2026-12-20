/**
 * Skills (KF D82): the agent uses those the person turned on, and installs one from a link when
 * they ask and say yes. Invented skills in temporary folders; GitHub is a stand-in that packs
 * them with the system's own tar.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fauxAssistantMessage,
  fauxToolCall,
  scriptedPi,
  type ScriptedPi,
} from './support/scripted-pi.js';
import { skillHead } from '../src/agent/skill-file.js';
import { parseSkillLink, readTar } from '../src/agent/skill-install.js';
import type { AgentService } from '../src/agent/service.js';
import type { AgentItem } from '../src/shared/agent.js';
import { copyPaper, settled, testService } from './support/test-agent.js';

type Ask = AgentItem & { kind: 'ask' };

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-skills-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

let count = 0;
let paper: string;
let data: string;
let home: string;
let pi: ScriptedPi;
let service: AgentService;
const services: AgentService[] = [];
/** The public repositories there are, as folders; each request made, with its headers. */
let repos: Record<string, string>;
let requests: { url: string; headers: Record<string, string> }[];
let pickedFolder: string | undefined;

const skillText = (name: string, description: string, body = 'Do it carefully.') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

function write(folder: string, files: Record<string, string>): string {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return folder;
}

/** A repository as GitHub packs it: everything in one folder named after it. */
function pack(folder: string): Buffer {
  const top = path.join(temp, `pack-${++count}`, 'repository-0a1b2c3');
  fs.cpSync(folder, top, { recursive: true });
  return execFileSync('tar', ['-czf', '-', '-C', path.dirname(top), path.basename(top)], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    maxBuffer: 50_000_000,
  });
}

const github: typeof fetch = (input, init) => {
  const url = String(input);
  requests.push({ url, headers: init?.headers as Record<string, string> });
  const repo = /^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\/.+$/.exec(url)?.[1];
  const folder = repo && repos[repo];
  if (folder) return Promise.resolve(new Response(new Uint8Array(pack(folder))));
  if (url === 'https://example.org/figures/SKILL.md')
    return Promise.resolve(new Response(skillText('plain-figures', 'Figures without clutter.')));
  return Promise.resolve(new Response('Not found', { status: 404 }));
};

function newService(): AgentService {
  const made = testService(
    { folder: paper, dataDir: data, loadEngine: () => pi.engine() },
    {
      skills: {
        folder: path.join(data, 'skills'),
        settingsFile: path.join(data, 'skills.json'),
        home,
        fetch: github,
      },
      askWhichFolder: () => Promise.resolve(pickedFolder),
    },
  );
  services.push(made);
  return made;
}

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });

async function question(): Promise<Ask> {
  for (;;) {
    const { items, running } = await service.state();
    const asked = items.find((item): item is Ask => item.kind === 'ask' && item.state === 'asking');
    if (asked) return asked;
    if (!running) throw new Error(`Nothing was asked: ${JSON.stringify(items)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const named = (name: string) => service.skills().find((skill) => skill.name === name);

beforeEach(() => {
  paper = copyPaper(path.join(temp, `paper-${++count}`), { reviewed: true });
  data = path.join(temp, `data-${count}`);
  home = path.join(temp, `home-${count}`);
  pi = scriptedPi({ dataDir: data });
  repos = {};
  requests = [];
  pickedFolder = undefined;
  service = newService();
});
afterEach(() => {
  for (const made of services.splice(0)) made.dispose();
});

describe('KF-D82: "people might have some skill to write paper": the agent loads skills', () => {
  beforeEach(() => {
    write(home, {
      '.claude/skills/clear-abstracts/SKILL.md': skillText(
        'clear-abstracts',
        'How we write abstracts.',
        'Say the number first. See references/examples.md.',
      ),
      '.claude/skills/clear-abstracts/references/examples.md': 'We weighed 40 kettles.\n',
      '.claude/skills/clear-abstracts/.secret': 'SECRET',
      '.claude/skills/palimtex-review/SKILL.md': skillText('palimtex-review', 'Built in.'),
      '.claude/skills/not-a-skill/readme.txt': 'Nothing.',
      '.codex/skills/tables/SKILL.md': skillText('tables', 'Tables that can be read.'),
      'plugins/writing/1.0.0/skills/plain-words/SKILL.md': skillText('plain-words', 'Plainly.'),
      '.claude/plugins/installed_plugins.json': JSON.stringify({
        plugins: {
          'writing@market': [{ installPath: path.join(home, 'plugins/writing/1.0.0') }],
        },
      }),
    });
    write(paper, { '.claude/skills/house-style/SKILL.md': skillText('house-style', 'Ours.') });
    fs.symlinkSync(
      path.join(home, '.claude/skills/clear-abstracts'),
      path.join(home, '.codex/skills/clear-abstracts'),
    );
  });

  it('finds those of other agents and the paper’s own, each once, all off', () => {
    expect(service.skills().map(({ name, from, place, on }) => [name, from, place, on])).toEqual([
      ['house-style', 'paper', '.claude/skills', false],
      ['clear-abstracts', 'computer', '~/.claude/skills', false],
      ['tables', 'computer', '~/.codex/skills', false],
      ['plain-words', 'computer', 'Claude Code plugin writing', false],
    ]);
  });

  it('tells the agent of those turned on, also in the middle of a conversation, and lets it read them', async () => {
    pi.say(fauxAssistantMessage('Hello.'));
    service.send('Hello');
    await settled(service);
    expect(pi.requests[0]).not.toContain('clear-abstracts');

    service.useSkill(named('clear-abstracts')!.id, true);
    pi.say(
      call('read_skill', { skill: 'clear-abstracts' }),
      call('read_skill', { skill: 'clear-abstracts', file: 'references/examples.md' }),
      fauxAssistantMessage('Read.'),
    );
    service.send('Improve the abstract.');
    const items = await settled(service);
    expect(pi.requests[1]).toContain('- clear-abstracts: How we write abstracts.');
    expect(pi.requests[1]).not.toContain('Tables that can be read');
    expect(pi.requests[2]).toContain('Say the number first');
    expect(pi.requests[2]).toContain(
      '~/.claude/skills/clear-abstracts, with references/examples.md',
    );
    expect(pi.requests[3]).toContain('We weighed 40 kettles.');
    expect(items.flatMap((item) => (item.kind === 'step' ? [item.text] : []))).toEqual([
      'Read the skill clear-abstracts',
      'Read the skill clear-abstracts, references/examples.md',
    ]);
    for (const sent of pi.requests) expect(sent).not.toContain(temp);
  });

  it('reads nothing outside a skill, and no skill that is off', async () => {
    service.useSkill(named('clear-abstracts')!.id, true);
    fs.symlinkSync(
      path.join(home, '.codex/skills/tables/SKILL.md'),
      path.join(home, '.claude/skills/clear-abstracts/link.md'),
    );
    pi.say(
      call('read_skill', { skill: 'tables' }),
      call('read_skill', { skill: 'clear-abstracts', file: '../tables/SKILL.md' }),
      call('read_skill', { skill: 'clear-abstracts', file: 'link.md' }),
      fauxAssistantMessage('No.'),
    );
    service.send('Read them.');
    const items = await settled(service);
    expect(items.flatMap((item) => (item.kind === 'step' ? [item.state] : []))).toEqual([
      'failed',
      'failed',
      'failed',
    ]);
    expect(pi.requests.at(-1)).not.toContain('Tables that can be read');
  });

  it('remembers which are on, for every paper; of two with one name only one can be', () => {
    write(home, { '.agents/skills/tables/SKILL.md': skillText('tables', 'Other tables.') });
    const [first, second] = service.skills().filter(({ name }) => name === 'tables');
    service.useSkill(first!.id, true);
    service.useSkill(second!.id, true);
    service = newService();
    expect(service.skills().filter(({ on }) => on)).toEqual([{ ...second, on: true }]);
    service.useSkill(second!.id, false);
    expect(service.skills().filter(({ on }) => on)).toEqual([]);
  });
});

describe('KF-D82: "If I give it a link and say install this skill"', () => {
  const figures = () =>
    write(path.join(temp, `repo-${++count}`), {
      'README.md': 'Skills.',
      'skills/quiet-figures/SKILL.md': skillText('quiet-figures', 'Figures without clutter.'),
      'skills/quiet-figures/scripts/check.sh': 'echo checked\n',
      '.claude/skills/quiet-figures/SKILL.md': skillText('quiet-figures', 'A copy.'),
      'skills/loud-figures/SKILL.md': skillText('loud-figures', 'Figures with clutter.'),
    });

  it('shows what it is, and installs it on a yes: it is on at once and can be read', async () => {
    repos['someone/figures'] = figures();
    fs.chmodSync(
      path.join(repos['someone/figures']!, 'skills/quiet-figures/scripts/check.sh'),
      0o755,
    );
    const link = 'https://github.com/someone/figures/tree/main/skills/quiet-figures';
    pi.say(
      call('install_skill', { link }),
      call('read_skill', { skill: 'quiet-figures' }),
      fauxAssistantMessage('Installed.'),
    );
    service.send(`Install this skill: ${link}`);
    const asked = await question();
    expect(asked).toMatchObject({
      what: 'skill',
      subject: 'quiet-figures',
      where: link,
      why: 'Figures without clutter.',
      parts: [
        { title: 'SKILL.md', text: expect.stringContaining('Do it carefully.') as string },
        { title: '1 more file', text: 'scripts/check.sh' },
      ],
    });
    expect(service.skills()).toEqual([]);

    service.answer(asked.id, true);
    await settled(service);
    expect(service.skills()).toMatchObject([
      { name: 'quiet-figures', from: 'here', place: link, on: true },
    ]);
    const script = path.join(data, 'skills/quiet-figures/scripts/check.sh');
    expect(fs.statSync(script).mode & 0o111).not.toBe(0);
    expect(pi.requests.at(-1)).toContain('Do it carefully.');
    // GitHub hears which repository, and nothing about the person or the paper.
    expect(requests).toEqual([
      {
        url: 'https://codeload.github.com/someone/figures/tar.gz/main',
        headers: { 'User-Agent': 'PalimTeX' },
      },
    ]);
  });

  it('a no installs nothing', async () => {
    repos['someone/figures'] = figures();
    pi.say(
      call('install_skill', { link: 'someone/figures', name: 'quiet-figures' }),
      fauxAssistantMessage('Not installed.'),
    );
    service.send('Install the quiet figures skill from someone/figures');
    service.answer((await question()).id, false);
    await settled(service);
    expect(service.skills()).toEqual([]);
  });

  it('a link with several skills says which there are, copies for other agents once', async () => {
    repos['someone/figures'] = figures();
    pi.say(
      call('install_skill', { link: 'https://github.com/someone/figures' }),
      fauxAssistantMessage('Which one?'),
    );
    service.send('Install this: https://github.com/someone/figures');
    const items = await settled(service);
    expect(items.at(-2)).toMatchObject({
      kind: 'step',
      state: 'done',
      text: 'Found 2 skills at https://github.com/someone/figures',
    });
    expect(pi.requests.at(-1)).toContain('- quiet-figures: Figures without clutter.');
    expect(pi.requests.at(-1)).toContain('- loud-figures');
  });

  it('works from the Skills page too: look, install, replace, remove', async () => {
    repos['someone/figures'] = figures();
    expect(await service.findSkills('someone/figures')).toEqual([
      {
        name: 'loud-figures',
        description: 'Figures with clutter.',
        files: ['SKILL.md'],
        replaces: false,
      },
      {
        name: 'quiet-figures',
        description: 'Figures without clutter.',
        files: ['SKILL.md', 'scripts/check.sh'],
        replaces: false,
      },
    ]);
    service.installSkill('quiet-figures');
    write(repos['someone/figures']!, {
      'skills/quiet-figures/SKILL.md': skillText('quiet-figures', 'Quieter still.'),
    });
    fs.rmSync(path.join(repos['someone/figures']!, 'skills/quiet-figures/scripts'), {
      recursive: true,
    });
    expect(
      (await service.findSkills('someone/figures')).map(({ name, replaces }) => [name, replaces]),
    ).toEqual([
      ['loud-figures', false],
      ['quiet-figures', true],
    ]);
    service.installSkill('quiet-figures');
    expect(named('quiet-figures')).toMatchObject({ description: 'Quieter still.', on: true });
    expect(fs.readdirSync(path.join(data, 'skills/quiet-figures'))).toEqual(['SKILL.md']);

    service.removeSkill(named('quiet-figures')!.id);
    expect(service.skills()).toEqual([]);
    expect(fs.readdirSync(path.join(data, 'skills'))).toEqual([]);
  });

  it('installs from a folder on this computer, and never removes another agent’s skill', async () => {
    pickedFolder = write(path.join(temp, `own-${++count}`, 'my-style'), {
      'SKILL.md': 'Write short sentences.',
      'list.txt': 'words',
      '.git/config': 'x',
    });
    expect(await service.installSkillFolder()).toBe('my-style');
    expect(named('my-style')).toMatchObject({ from: 'here', place: 'From a folder', on: true });
    expect(fs.readdirSync(path.join(data, 'skills/my-style')).sort()).toEqual([
      'SKILL.md',
      'list.txt',
    ]);
    write(home, { '.claude/skills/tables/SKILL.md': skillText('tables', 'Tables.') });
    expect(() => service.removeSkill(named('tables')!.id)).toThrow(/Only skills installed here/);
    expect(named('tables')).toBeDefined();
  });

  it('a whole repository that is one skill, and the address of a SKILL.md', async () => {
    repos['someone/one-skill'] = write(path.join(temp, `repo-${++count}`), {
      'SKILL.md': skillText('one-skill', 'Just one.'),
      'reference.md': 'More.',
      '.github/workflows/test.yml': 'x',
    });
    expect(await service.findSkills('https://github.com/someone/one-skill')).toMatchObject([
      { name: 'one-skill', files: ['SKILL.md', 'reference.md'] },
    ]);
    expect(await service.findSkills('https://example.org/figures/SKILL.md')).toMatchObject([
      { name: 'plain-figures', files: ['SKILL.md'] },
    ]);
  });

  it('says what is wrong with a link in plain words', async () => {
    repos['someone/paper'] = write(path.join(temp, `repo-${++count}`), { 'main.tex': 'x' });
    const problem = (link: string) =>
      service.findSkills(link).then(
        () => 'found',
        (error: unknown) => (error as Error).message,
      );
    expect(await problem('https://example.org/page')).toMatch(/^This is no link to a skill/);
    expect(await problem('someone/nothing')).toBe(
      'There is no public repository someone/nothing on GitHub.',
    );
    expect(await problem('someone/paper')).toMatch(/^There is no skill in someone\/paper/);
    expect(await problem('https://example.org/other/SKILL.md')).toBe(
      'There is nothing at that address.',
    );
  });

  it('takes the links people have', () => {
    const at = (folder: string, ref = 'HEAD', skill?: string) => ({
      kind: 'github',
      repo: 'someone/skills',
      ref,
      folder,
      ...(skill ? { skill } : {}),
    });
    expect(parseSkillLink('someone/skills')).toEqual(at(''));
    expect(parseSkillLink('someone/skills@tables')).toEqual(at('', 'HEAD', 'tables'));
    expect(parseSkillLink('https://github.com/someone/skills.git')).toEqual(at(''));
    expect(parseSkillLink('https://github.com/someone/skills/')).toEqual(at(''));
    expect(parseSkillLink('https://github.com/someone/skills/tree/v2/a/b')).toEqual(
      at('a/b', 'v2'),
    );
    expect(
      parseSkillLink('https://github.com/someone/skills/blob/main/a/SKILL.md?plain=1'),
    ).toEqual(at('a', 'main'));
    expect(
      parseSkillLink('https://raw.githubusercontent.com/someone/skills/main/a/SKILL.md'),
    ).toEqual(at('a', 'main'));
    expect(
      parseSkillLink('https://raw.githubusercontent.com/someone/skills/refs/heads/main/a/SKILL.md'),
    ).toEqual(at('a', 'main'));
    expect(parseSkillLink('https://skills.sh/someone/skills/tables')).toEqual(
      at('', 'HEAD', 'tables'),
    );
    expect(
      parseSkillLink('npx skills add https://github.com/someone/skills --skill tables'),
    ).toEqual(at('', 'HEAD', 'tables'));
    expect(parseSkillLink('npx skills add someone/skills@tables -g -y')).toEqual(
      at('', 'HEAD', 'tables'),
    );
    expect(parseSkillLink('install this skill: <https://github.com/someone/skills>.')).toEqual(
      at(''),
    );
    expect(parseSkillLink('http://github.com/someone/skills')).toBeUndefined();
    expect(parseSkillLink('https://github.com/someone/skills/issues/3')).toBeUndefined();
    expect(parseSkillLink('tables')).toBeUndefined();
  });

  it('unpacks only plain files that stay inside', () => {
    const entry = (name: string, type: string, content = '') => {
      const head = Buffer.alloc(512);
      head.write(name, 0);
      head.write('0000644\0', 100);
      head.write(content.length.toString(8).padStart(11, '0'), 124);
      head.write(type, 156);
      const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
      body.write(content);
      return Buffer.concat([head, body]);
    };
    const long = `top/${'d'.repeat(120)}/SKILL.md`;
    const pax = `${long.length + 10} path=${long}\n`;
    const tar = Buffer.concat([
      entry('pax_global_header', 'g', '52 comment=0a1b2c3\n'),
      entry('top/', '5'),
      entry('top/SKILL.md', '0', 'good'),
      entry('top/../../outside', '0', 'bad'),
      entry('top/a\\b', '0', 'bad'),
      entry('top/link', '2'),
      entry('top/x', 'x', pax),
      entry('top/short', '0', 'long'),
      Buffer.alloc(1024),
    ]);
    expect(readTar(tar).map((file) => [file.path, file.data.toString()])).toEqual([
      ['SKILL.md', 'good'],
      [long.slice(4), 'long'],
    ]);
    expect(() => readTar(entry('top/SKILL.md', '0', 'good').subarray(0, 514))).toThrow(/damaged/);
  });

  it('reads the head of a SKILL.md however it is written', () => {
    const head = (yaml: string) => skillHead(`---\n${yaml}\n---\nText`, 'folder');
    expect(head('name: a\ndescription: Use it, e.g.: now # note')).toEqual({
      name: 'a',
      description: 'Use it, e.g.: now',
    });
    expect(head('description: "Say \\"hi\\""\nname: \'it\'\'s\'')).toEqual({
      name: "it's",
      description: 'Say "hi"',
    });
    expect(head('name: b\ndescription: >-\n  One line\n  and more.\nother: x').description).toBe(
      'One line and more.',
    );
    expect(head('name: b\ndescription: |\n  One.\n\n  Two.').description).toBe('One. Two.');
    expect(head('name: b\ndescription: One\n  and two.\nmetadata:\n  name: c')).toEqual({
      name: 'b',
      description: 'One and two.',
    });
    expect(skillHead('No head.', 'folder')).toEqual({ name: 'folder', description: '' });
    expect(skillHead('---\r\nname: w\r\n---\r\n', 'folder').name).toBe('w');
  });
});
