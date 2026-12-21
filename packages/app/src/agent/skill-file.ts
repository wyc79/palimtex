/**
 * A skill as agents share them: a folder with a `SKILL.md`, whose head gives its name and says
 * when to use it, and whatever files that names (https://agentskills.io).
 */
export const SKILL_FILE = 'SKILL.md';

const MAX_NAME = 64;
const MAX_DESCRIPTION = 1000;

export interface SkillHead {
  name: string;
  description: string;
}

/** Its name and description; the folder's name when the file gives none. */
export function skillHead(text: string, folderName: string): SkillHead {
  const head = /^\uFEFF?---[ \t]*\r?\n([^]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? '';
  const name = oneLine(field(head, 'name')) || folderName;
  return {
    name: name.slice(0, MAX_NAME),
    description: oneLine(field(head, 'description')).slice(0, MAX_DESCRIPTION),
  };
}

/** One text value of the YAML at the top: bare, quoted, or a block, over as many lines as it has. */
function field(head: string, key: string): string {
  const lines = head.split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (at < 0) return '';
  const first = lines[at]!.slice(key.length + 1).trim();
  const rest: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && !/^\s/.test(line)) break;
    rest.push(line.trim());
  }
  if (/^[>|][0-9+-]*(?:\s+#.*)?$/.test(first)) return rest.join('\n');
  const value = [first, ...rest].join(' ').trim();
  const quoted = /^"((?:[^"\\]|\\.)*)"|^'((?:[^']|'')*)'/.exec(value);
  if (quoted?.[1] !== undefined) return quoted[1].replace(/\\(["\\/])/g, '$1').replace(/\\n/g, ' ');
  if (quoted?.[2] !== undefined) return quoted[2].replaceAll("''", "'");
  return value.replace(/\s+#.*$/, '');
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** What a skill's folder is called here. */
export function skillFolderName(name: string): string {
  return name
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, MAX_NAME);
}
