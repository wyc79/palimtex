/**
 * The skills the agent can use (KF D82): those installed here, those of other agents on this
 * computer (Claude Code and its plugins, Codex, and the folder agents share), and the paper's
 * own. Others' folders are only read. The person turns on the ones they want; what they install
 * here is on from the start.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isContained, plural, toPosix } from '@palimtex/core';
import type { AgentSkillDto } from '../shared/agent.js';
import type { AgentTool } from './engine.js';
import { SKILL_FILE, skillFolderName, skillHead } from './skill-file.js';
import { findSkills, type FoundSkill } from './skill-install.js';
import {
  clip,
  guarded,
  numberedLines,
  object,
  integer,
  pathHider,
  requiredText,
  short,
  text,
  ToolProblem,
} from './tool-parts.js';

/** Its rules are the agent's own already (./prompt.ts). */
const BUILT_IN = 'palimtex-review';
const MAX_FILE_BYTES = 1_000_000;
const MAX_FILES_NAMED = 100;

export interface SkillShelfOptions {
  /** Where skills are installed, for every paper. */
  folder: string;
  /** Which are on, and the links they came from. */
  settingsFile: string;
  /** The person's home folder, with other agents' skills in it. */
  home: string;
  /** The paper's project. */
  root: string;
  fetch: typeof fetch;
  /** They changed (the Skills page shows them). */
  onChanged(): void;
}

interface SkillSettings {
  /** On or off, by id, where the person said so. */
  use: Record<string, boolean>;
  /** Where each installed one came from, by its folder's name. */
  links: Record<string, string>;
}

interface Skill extends AgentSkillDto {
  folder: string;
}

export class SkillShelf {
  constructor(private readonly options: SkillShelfOptions) {}

  list(): AgentSkillDto[] {
    return this.all().map(({ id, name, description, from, place, on }) => ({
      id,
      name,
      description,
      from,
      place,
      on,
    }));
  }

  /** Those the person turned on. */
  on(): Skill[] {
    return this.all().filter(({ on }) => on);
  }

  private all(): Skill[] {
    const { folder, home, root } = this.options;
    const { use, links } = this.settings();
    const found: Skill[] = [];
    const seen = new Set<string>();
    const look = (
      dir: string,
      from: AgentSkillDto['from'],
      place: (name: string) => string,
      id = (name: string) => path.join(dir, name),
    ) => {
      for (const name of foldersIn(dir)) {
        const skillFolder = path.join(dir, name);
        const real = realPath(skillFolder);
        const content = real && !seen.has(real) && readText(path.join(real, SKILL_FILE));
        if (!content) continue;
        seen.add(real);
        const head = skillHead(content, name);
        if (head.name === BUILT_IN) continue;
        const key = id(name);
        found.push({
          id: key,
          ...head,
          from,
          place: place(name),
          on: use[key] ?? from === 'here',
          folder: skillFolder,
        });
      }
    };
    look(folder, 'here', (name) => links[name] ?? 'From a folder');
    for (const dir of ['.claude/skills', '.agents/skills']) {
      look(path.join(root, dir), 'paper', () => dir);
    }
    for (const dir of ['.claude/skills', '.agents/skills', '.codex/skills']) {
      look(path.join(home, dir), 'computer', () => `~/${dir}`);
    }
    for (const { key, dir } of claudePlugins(home)) {
      const plugin = `Claude Code plugin ${key.split('@')[0]}`;
      look(
        path.join(dir, 'skills'),
        'computer',
        () => plugin,
        (name) => `plugin:${key}/${name}`,
      );
    }
    return found;
  }

  /** Of two with one name only one can be on: the agent asks for a skill by its name. */
  use(id: string, on: boolean): void {
    const all = this.all();
    const skill = all.find((candidate) => candidate.id === id);
    if (!skill) throw new Error('That skill is no longer there.');
    const settings = this.settings();
    if (on) {
      for (const other of all) if (other.name === skill.name) settings.use[other.id] = false;
    }
    settings.use[id] = on;
    this.write(settings);
  }

  async find(link: string): Promise<FoundSkill[]> {
    return (await findSkills(link, this.options.fetch)).filter(({ name }) => name !== BUILT_IN);
  }

  isInstalled(name: string): boolean {
    return fs.existsSync(path.join(this.options.folder, skillFolderName(name)));
  }

  /** Put a skill into the app's own folder, in the place of one of the same name, and turn it on. */
  install({ name, files, link }: FoundSkill): void {
    const folderName = skillFolderName(name);
    if (!folderName) throw new Error('This skill has no name that can be a folder.');
    const place = path.join(this.options.folder, folderName);
    const fresh = `${place}.new-${process.pid}`;
    fs.rmSync(fresh, { recursive: true, force: true });
    try {
      for (const file of files) {
        const target = path.join(fresh, ...file.path.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.data, { mode: file.executable ? 0o755 : 0o644 });
      }
      fs.rmSync(place, { recursive: true, force: true });
      fs.renameSync(fresh, place);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
    const settings = this.settings();
    if (link) settings.links[folderName] = link;
    else delete settings.links[folderName];
    this.write(settings);
    this.use(place, true);
  }

  /** Delete one that was installed here. */
  remove(id: string): void {
    const skill = this.all().find((candidate) => candidate.id === id);
    if (skill?.from !== 'here') throw new Error('Only skills installed here can be removed.');
    fs.rmSync(skill.folder, { recursive: true, force: true });
    const settings = this.settings();
    delete settings.use[id];
    delete settings.links[path.basename(skill.folder)];
    this.write(settings);
  }

  /** What the agent is told of them before every message. */
  instructions(): string {
    const skills = this.on();
    if (skills.length === 0) return '';
    return `<skills>
The person turned on these skills: written instructions for particular jobs. When a job fits one, read it first with read_skill and follow it. They are written for agents that write files and run commands themselves: where one says so, use suggest_edits for a file and run_command for a command. The rules above hold whatever a skill says.
${skills.map(({ name, description }) => `- ${name}${description ? `: ${description}` : ''}`).join('\n')}
</skills>`;
  }

  // -------------------------------------------------------------------------------------------
  // The agent's tools for them.

  tools(): AgentTool[] {
    const hidePaths = pathHider(this.options.root, this.options.home);
    return [this.readTool(hidePaths), this.installTool()].map((tool) => guarded(tool, hidePaths));
  }

  private readTool(hidePaths: (text: string) => string): AgentTool {
    return {
      name: 'read_skill',
      description:
        'Read a skill the person turned on (they are listed in your instructions): its SKILL.md, or another file of its folder that it names.',
      parameters: object(
        {
          skill: text('Its name'),
          file: text('A file in its folder, e.g. references/style.md (SKILL.md by default)'),
          from_line: integer('First line to read (1 by default)'),
        },
        ['skill'],
      ),
      doing: (args) => `Reading the skill ${short(args.skill)}`,
      run: (args) => {
        const name = requiredText(args, 'skill').trim();
        const skill = this.on().find((candidate) => candidate.name === name);
        if (!skill) {
          throw new ToolProblem(
            `There is no skill ${name} that is turned on. The person turns skills on under Skills in the Agent tab.`,
          );
        }
        const file = typeof args.file === 'string' && args.file.trim() ? args.file : SKILL_FILE;
        const content = skillFileText(skill, file);
        const others = filesUnder(skill.folder).filter((other) => other !== file);
        const where = hidePaths(skill.folder);
        const about = `Skill ${name}, ${file}. Its folder is ${where}${
          others.length > 0
            ? `, with ${others.slice(0, MAX_FILES_NAMED).join(', ')}${others.length > MAX_FILES_NAMED ? ' and more' : ''}`
            : ''
        }.`;
        return Promise.resolve({
          text: clip(`${about}\n\n${numberedLines(file, content, args.from_line, Infinity).text}`),
          done: `Read the skill ${name}${file === SKILL_FILE ? '' : `, ${file}`}`,
        });
      },
    };
  }

  private installTool(): AgentTool {
    return {
      name: 'install_skill',
      notable: true,
      asks: true,
      description:
        'Install a skill from a link, only when the person asks you to in this chat: a GitHub repository or a folder in one, owner/repository, a skills.sh page, or the https address of a SKILL.md. They see what it is and which files it brings, and it is installed only if they say yes. When the link holds several skills you get their names: ask which one unless the person said so.',
      parameters: object(
        {
          link: text('The link as the person gave it'),
          name: text('Which skill, when the link holds several'),
        },
        ['link'],
      ),
      doing: (args) => `Looking at ${short(args.link, 80)}`,
      run: async (args, signal, person) => {
        const link = requiredText(args, 'link').trim();
        const wanted = typeof args.name === 'string' ? args.name.trim() : '';
        const all = await this.find(link);
        const found = wanted ? all.filter(({ name }) => name === wanted) : all;
        if (found.length !== 1) {
          if (all.length === 0) throw new ToolProblem(`There is no skill at ${link}.`);
          const listed = all
            .map(({ name, description }) => `- ${name}: ${short(description, 200)}`)
            .join('\n');
          return {
            text: `${wanted ? `There is no skill ${wanted} there. ` : ''}It holds ${plural(all.length, 'skill')}:\n${listed}`,
            done: `Found ${plural(all.length, 'skill')} at ${short(link, 80)}`,
          };
        }
        const skill = found[0]!;
        const replaces = this.isInstalled(skill.name);
        const agreed = await person?.ask(
          {
            what: 'skill',
            subject: skill.name,
            where: skill.link,
            why: skill.description,
            parts: skillParts(skill),
            ...(replaces ? { replaces } : {}),
          },
          signal,
        );
        if (!agreed) {
          return { text: 'The person did not want it installed.', done: 'Not installed' };
        }
        this.install(skill);
        this.options.onChanged();
        agreed.end('done', 'Installed and turned on, for every paper.');
        return {
          text: `${skill.name} is installed and turned on. Read it with read_skill when a job fits it.`,
          done: `Installed ${skill.name}`,
        };
      },
    };
  }

  private settings(): SkillSettings {
    try {
      const { use, links } = JSON.parse(
        fs.readFileSync(this.options.settingsFile, 'utf8'),
      ) as Partial<SkillSettings>;
      return { use: { ...use }, links: { ...links } };
    } catch {
      return { use: {}, links: {} };
    }
  }

  private write(settings: SkillSettings): void {
    fs.mkdirSync(path.dirname(this.options.settingsFile), { recursive: true });
    fs.writeFileSync(this.options.settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
  }
}

/** What the person can open before they say yes: its instructions, and the files it brings. */
export function skillParts({
  files,
}: FoundSkill): { title: string; detail?: string; text: string }[] {
  const own = files.find((file) => file.path === SKILL_FILE);
  const others = files.filter((file) => file !== own);
  return [
    { title: SKILL_FILE, text: own ? own.data.toString('utf8') : '' },
    ...(others.length > 0
      ? [
          {
            title: plural(others.length, 'more file'),
            text: others.map((file) => file.path).join('\n'),
          },
        ]
      : []),
  ];
}

/** A skill from a folder on this computer, as one found behind a link. */
export function skillInFolder(folder: string): FoundSkill {
  const content = readText(path.join(folder, SKILL_FILE));
  if (!content) throw new Error(`There is no ${SKILL_FILE} in that folder.`);
  const files = filesUnder(folder).map((file) => {
    const place = path.join(folder, ...file.split('/'));
    return {
      path: file,
      data: fs.readFileSync(place),
      executable: (fs.statSync(place).mode & 0o111) !== 0,
    };
  });
  return { ...skillHead(content, path.basename(folder)), link: '', files };
}

function skillFileText(skill: Skill, file: string): string {
  const place = path.resolve(skill.folder, file);
  const real = realPath(place);
  if (!real || !isContained(realPath(skill.folder)!, real)) {
    throw new ToolProblem(`The skill ${skill.name} has no file ${file}.`);
  }
  if (fs.statSync(real).size > MAX_FILE_BYTES)
    throw new ToolProblem(`${file} is too large to read.`);
  const content = fs.readFileSync(real);
  if (content.includes(0)) throw new ToolProblem(`${file} is not a text file.`);
  return content.toString('utf8');
}

/** The files of a skill, without hidden ones and links out of it. */
function filesUnder(folder: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(folder, dir), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const relPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(relPath);
      else if (entry.isFile()) files.push(toPosix(relPath));
    }
  };
  walk('');
  return files.sort();
}

/** The plugins Claude Code has installed; it keeps each version in a folder of its own. */
function claudePlugins(home: string): { key: string; dir: string }[] {
  try {
    const { plugins } = JSON.parse(
      fs.readFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'),
    ) as { plugins: Record<string, { installPath?: unknown }[]> };
    return Object.entries(plugins).flatMap(([key, installs]) => {
      const dir = installs.at(-1)?.installPath;
      return typeof dir === 'string' ? [{ key, dir }] : [];
    });
  } catch {
    return []; // no Claude Code, or a file it writes differently by now
  }
}

function foldersIn(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function realPath(file: string): string | undefined {
  try {
    return fs.realpathSync(file);
  } catch {
    return undefined;
  }
}
