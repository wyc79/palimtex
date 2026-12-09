#!/usr/bin/env node
// Install (or update) the palimtex-review skill in agents' skills folders, replacing the copy
// there: an agent reading a copy from before the skill changed misses commands (KF D37).
//
//   node skills/palimtex-review-skill/install.mjs [<skills folder>...]
//
// With no folder, installs into each of ~/.claude/skills, ~/.agents/skills and ~/.codex/skills
// that exists.
import console from 'node:console';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

const SKILL = fileURLToPath(new URL('./palimtex-review', import.meta.url));
const NAME = path.basename(SKILL);

const given = process.argv.slice(2);
const targets =
  given.length > 0
    ? given.map((dir) => path.resolve(dir))
    : ['.claude', '.agents', '.codex']
        .map((dir) => path.join(os.homedir(), dir, 'skills'))
        .filter((dir) => fs.existsSync(dir));

if (targets.length === 0) {
  console.error(
    'No skills folder found (~/.claude/skills, ~/.agents/skills, ~/.codex/skills); name one.',
  );
  process.exit(1);
}
for (const dir of targets) {
  const to = path.join(dir, NAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(SKILL, to, { recursive: true });
  console.log(`Installed ${NAME} in ${to}`);
}
