/**
 * Finding the skills behind a link a person gave (KF D82): a GitHub repository or a folder in
 * one, `owner/repository`, a skills.sh page, the command such pages show, or the address of a
 * `SKILL.md`. Everything is read into memory; nothing is written before the person says yes.
 */
import * as path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { errorMessage } from '@palimtex/core';
import { SKILL_FILE, skillHead, type SkillHead } from './skill-file.js';

const MAX_DOWNLOAD_BYTES = 80_000_000;
const MAX_UNPACKED_BYTES = 400_000_000;
/** One skill is instructions and some scripts, not a dataset. */
const MAX_SKILL_BYTES = 30_000_000;
const MAX_SKILL_FILES = 1000;
const TIMEOUT_MS = 60_000;

export interface SkillFile {
  /** Within the skill's folder, with `/`. */
  path: string;
  data: Buffer;
  executable: boolean;
}

export interface FoundSkill extends SkillHead {
  /** Where it is from, for the person; empty for a folder on this computer. */
  link: string;
  files: SkillFile[];
}

/** What a link points at. */
type Source =
  | { kind: 'github'; repo: string; ref: string; folder: string; skill?: string }
  | { kind: 'file'; url: string };

const NAME = '[\\w.-]+';

export function parseSkillLink(given: string): Source | undefined {
  // `npx skills add owner/repository --skill name`, as skill pages show it.
  const skill = /\s(?:--skill|-s)[ =]["']?([\w.-]+)/.exec(given)?.[1];
  const words = given.trim().split(/\s+/);
  const link = (
    words.find((word) => /^https?:\/\//.test(word)) ??
    words.find((word) => word.includes('/')) ??
    ''
  )
    .replace(/^["'<(]+|["'>),.]+$/g, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
  const github = (repo: string, ref = 'HEAD', folder = '', name = skill): Source => ({
    kind: 'github',
    repo: repo.replace(/\.git$/, ''),
    ref,
    folder: folder.replace(new RegExp(`(^|/)${SKILL_FILE}$`, 'i'), ''),
    ...(name ? { skill: name } : {}),
  });
  let found = new RegExp(`^(${NAME}/${NAME})(?:@(${NAME})|/(.+))?$`).exec(link);
  if (found && !/^https?:/.test(link)) {
    return github(found[1]!, 'HEAD', found[3], found[2] ?? skill);
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  const place = decodeURIComponent(url.pathname).slice(1);
  switch (url.hostname.replace(/^www\./, '')) {
    case 'github.com':
      found = new RegExp(`^(${NAME}/${NAME})(?:/(?:tree|blob|raw)/([^/]+)(?:/(.*))?)?$`).exec(
        place,
      );
      return found ? github(found[1]!, found[2], found[3]) : undefined;
    case 'raw.githubusercontent.com':
      found = new RegExp(`^(${NAME}/${NAME})/(?:refs/heads/)?([^/]+)/(.+)$`).exec(place);
      return found ? github(found[1]!, found[2], found[3]) : undefined;
    case 'skills.sh':
      found = new RegExp(`^(${NAME}/${NAME})(?:/(${NAME}))?$`).exec(place);
      return found ? github(found[1]!, 'HEAD', '', found[2] ?? skill) : undefined;
    default:
      return /\.md$/i.test(place) ? { kind: 'file', url: url.href } : undefined;
  }
}

export async function findSkills(link: string, fetcher: typeof fetch): Promise<FoundSkill[]> {
  const source = parseSkillLink(link);
  if (!source) {
    throw new Error(
      'This is no link to a skill. It can be a GitHub repository or a folder in one, owner/repository, a skills.sh page, or the https address of a SKILL.md.',
    );
  }
  if (source.kind === 'file') {
    const data = await download(source.url, fetcher, 'There is nothing at that address.');
    const head = skillHead(data.toString('utf8'), '');
    if (!head.name) throw new Error('That file is not a skill: it gives no name at its top.');
    return [{ ...head, link: source.url, files: [{ path: SKILL_FILE, data, executable: false }] }];
  }
  const { repo, ref, folder, skill } = source;
  const packed = await download(
    `https://codeload.github.com/${repo}/tar.gz/${encodeURIComponent(ref)}`,
    fetcher,
    `There is no public repository ${repo}${ref === 'HEAD' ? '' : ` with ${ref}`} on GitHub.`,
  );
  let tar: Buffer;
  try {
    tar = await promisify(gunzip)(packed, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (error) {
    throw new Error(`${repo} could not be unpacked: ${errorMessage(error)}`);
  }
  const all = skillsAmong(readTar(tar), folder, repo, ref);
  const named = skill ? all.filter((found) => matches(found, skill)) : all;
  if (named.length === 0) {
    const where = `${repo}${folder ? `/${folder}` : ''}`;
    throw new Error(
      skill && all.length > 0
        ? `${where} has no skill ${skill}.`
        : `There is no skill in ${where}: a skill is a folder with a ${SKILL_FILE}.`,
    );
  }
  return named;
}

const matches = ({ name, link }: FoundSkill, wanted: string) =>
  [name, path.posix.basename(link)].some((own) => own.toLowerCase() === wanted.toLowerCase());

async function download(url: string, fetcher: typeof fetch, missing: string): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { 'User-Agent': 'PalimTeX' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error(`${new URL(url).hostname} could not be reached.`);
  }
  if (response.status === 404) throw new Error(missing);
  if (!response.ok || !response.body) {
    throw new Error(`${new URL(url).hostname} answered ${response.status}.`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_DOWNLOAD_BYTES) {
      throw new Error(
        `This is larger than ${MAX_DOWNLOAD_BYTES / 1_000_000} MB, so not just a skill.`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Each folder with a `SKILL.md`, in or under `folder`; of copies of one, the first by place. */
function skillsAmong(files: SkillFile[], folder: string, repo: string, ref: string): FoundSkill[] {
  const under = folder ? `${folder.replace(/\/+$/, '')}/` : '';
  const folders = files
    .filter((file) => file.path.startsWith(under) && path.posix.basename(file.path) === SKILL_FILE)
    .map((file) => ({ file, dir: path.posix.dirname(file.path) }))
    // Copies kept for other agents are in hidden folders, or further down.
    .sort(
      (a, b) =>
        Number(isHidden(a.dir)) - Number(isHidden(b.dir)) ||
        a.dir.split('/').length - b.dir.split('/').length ||
        a.dir.localeCompare(b.dir),
    );
  const found = new Map<string, FoundSkill>();
  for (const { file, dir } of folders) {
    const top = dir === '.';
    const head = skillHead(file.data.toString('utf8'), path.posix.basename(top ? repo : dir));
    if (found.has(head.name)) continue;
    const own = top
      ? files.filter(({ path: at }) => !isHidden(at))
      : files.filter(({ path: at }) => at.startsWith(`${dir}/`));
    const size = own.reduce((sum, { data }) => sum + data.length, 0);
    if (own.length > MAX_SKILL_FILES || size > MAX_SKILL_BYTES) continue;
    found.set(head.name, {
      ...head,
      link: `https://github.com/${repo}${top && ref === 'HEAD' ? '' : `/tree/${ref}`}${top ? '' : `/${dir}`}`,
      files: own
        .map((one) => (top ? one : { ...one, path: one.path.slice(dir.length + 1) }))
        .sort(inOrder),
    });
  }
  return [...found.values()];
}

/** Its instructions first, then by name. */
const inOrder = (a: SkillFile, b: SkillFile) =>
  Number(b.path === SKILL_FILE) - Number(a.path === SKILL_FILE) || a.path.localeCompare(b.path);

const isHidden = (file: string) =>
  file !== '.' && file.split('/').some((part) => part.startsWith('.'));

/**
 * The files in a tar archive, without the one folder GitHub puts them all in. Only plain files
 * with a path that stays inside: no links, devices or `..`.
 */
export function readTar(tar: Buffer): SkillFile[] {
  const files: SkillFile[] = [];
  const string = (from: number, length: number) => {
    const raw = tar.subarray(from, from + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end < 0 ? length : end).toString('utf8');
  };
  let longPath: string | undefined;
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const size = Number.parseInt(string(at + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(tar[at + 156]!);
    const mode = Number.parseInt(string(at + 100, 8).trim() || '0', 8);
    const prefix = string(at + 345, 155);
    const name = longPath ?? (prefix ? `${prefix}/` : '') + string(at, 100);
    const data = tar.subarray(at + 512, at + 512 + size);
    if (!Number.isFinite(size) || data.length < size) throw new Error('The archive is damaged.');
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      longPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1] ?? longPath;
      continue;
    }
    if (type === 'L') {
      longPath = data.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }
    if (type === 'g') continue;
    longPath = undefined;
    if (type !== '0' && type !== '\0') continue;
    const inside = name.split('/').slice(1);
    if (inside.length === 0 || inside.some((part) => !isSafePart(part))) continue;
    files.push({ path: inside.join('/'), data, executable: (mode & 0o111) !== 0 });
  }
  return files;
}

/** A name that is a plain file or folder on every system. */
const isSafePart = (part: string) =>
  part !== '' && part !== '.' && part !== '..' && !/[\\:\p{Cc}]/u.test(part);
