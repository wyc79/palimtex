/**
 * Folder catalogues: each code folder's `AGENTS.md` says what it owns and where everything is,
 * so a task finds what exists before adding something new. This keeps them true: every file is
 * named in the nearest catalogue above it, every path a catalogue names exists, every fixture
 * folder is listed, and each catalogue has its header, stays short, and is in the root index.
 * Rules: root `AGENTS.md`, "Layout: folder catalogues".
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

/** Folders with a catalogue; a file belongs to the deepest one above it. */
const CATALOGUES = [
  'packages/core/src',
  'packages/core/src/pdf',
  'packages/core/src/snapshots',
  'packages/core/src/submission',
  'packages/core/src/references',
  'packages/core/test',
  'packages/cli',
  'packages/extension',
  'packages/extension/src',
  'packages/extension/src/settings',
  'packages/extension/src/sidebar',
  'packages/extension/test',
  'packages/webview-doc',
  'packages/webview-pdf',
  'packages/app',
  'packages/app/src',
  'packages/app/src/agent',
  'packages/app/src/host/vscode',
  'packages/app/src/shared',
  'packages/app/src/speech',
  'packages/app/src/workbench',
  'scripts/webview-scenarios',
  'scripts/vscode-scenarios',
  'tests/fixtures',
];

/** Folders whose every file must be named (fixtures name only their top-level folders). */
const COVERED = [
  'packages/core/src',
  'packages/core/test',
  'packages/cli/src',
  'packages/cli/test',
  'packages/extension/src',
  'packages/extension/test',
  'packages/extension/scripts',
  'packages/extension/media',
  'packages/webview-doc/src',
  'packages/webview-doc/test',
  'packages/webview-pdf/src',
  'packages/webview-pdf/test',
  'packages/app/src',
  'packages/app/test',
  'packages/app/scripts',
  'scripts/webview-scenarios',
  'scripts/vscode-scenarios',
];

const MAX_LINES = 60;
const FILE_EXTENSION =
  /\.(ts|tsx|mts|mjs|cjs|js|json|css|html|md|tex|bib|cls|sty|png|svg|jpg|jpeg|pdf|gz)$/;

function walk(relDir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(REPO, relDir), { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') out.push(...walk(rel));
    } else if (entry.name !== 'AGENTS.md' && entry.name !== '.DS_Store') {
      out.push(rel);
    }
  }
  return out;
}

function catalogueFor(rel: string): string {
  return CATALOGUES.filter((dir) => rel.startsWith(`${dir}/`)).sort(
    (a, b) => b.length - a.length,
  )[0]!;
}

const read = (dir: string) => fs.readFileSync(path.join(REPO, dir, 'AGENTS.md'), 'utf8');
const backticked = (text: string) => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);
/** A backticked token that names a file or folder (not a package, command or code). */
const isPath = (token: string) =>
  !/[\s*<>()=,{}]/.test(token) &&
  !token.startsWith('@') &&
  (token.includes('/') || FILE_EXTENSION.test(token));

describe('folder catalogues', () => {
  it('each catalogue exists with its header, at most 60 lines, and is in the root index', () => {
    const root = fs.readFileSync(path.join(REPO, 'AGENTS.md'), 'utf8');
    for (const dir of CATALOGUES) {
      expect(fs.existsSync(path.join(REPO, dir, 'AGENTS.md')), `${dir}/AGENTS.md`).toBe(true);
      const text = read(dir);
      expect(text.startsWith('---\n'), `${dir}: front matter`).toBe(true);
      expect(text, `${dir}: name`).toMatch(/^name: \S/m);
      expect(text, `${dir}: description`).toMatch(/^description: \S/m);
      expect(text.trimEnd().split('\n').length, `${dir}: lines`).toBeLessThanOrEqual(MAX_LINES);
      expect(root, `root index links ${dir}`).toContain(`(${dir}/AGENTS.md)`);
    }
  });

  it('every file is named in the nearest catalogue above it', () => {
    const missing: string[] = [];
    for (const dir of COVERED) {
      for (const file of walk(dir)) {
        const owner = catalogueFor(file);
        if (!backticked(read(owner)).includes(file.slice(owner.length + 1))) {
          missing.push(`${file} (in ${owner}/AGENTS.md)`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('every fixture folder is listed in the fixtures catalogue', () => {
    const names = backticked(read('tests/fixtures'));
    const folders = fs
      .readdirSync(path.join(REPO, 'tests/fixtures'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${entry.name}/`);
    expect(folders.filter((folder) => !names.includes(folder))).toEqual([]);
  });

  it('every path a catalogue names exists', () => {
    const broken: string[] = [];
    for (const dir of CATALOGUES) {
      for (const token of backticked(read(dir)).filter(isPath)) {
        if (!fs.existsSync(path.join(REPO, dir, token))) broken.push(`${dir}/AGENTS.md: ${token}`);
      }
    }
    expect(broken).toEqual([]);
  });
});
