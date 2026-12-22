import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// `npm run refresh:extension` builds, then runs this script. The tests run the script inside an
// invented repo layout, with `git` and `code` replaced by recording stand-ins on PATH.
const SCRIPT = fileURLToPath(new URL('../scripts/refresh-stable-copy.mjs', import.meta.url));

let tmp: string;
let repo: string;
let bin: string;
let dist: string;

beforeEach(() => {
  // Node reports the script's real path (macOS: /var is /private/var), so compare against that.
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-refresh-copy-')));
  repo = path.join(tmp, 'repo');
  bin = path.join(tmp, 'bin');
  const extension = path.join(repo, 'packages', 'extension');
  dist = path.join(extension, 'dist');
  fs.mkdirSync(path.join(extension, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(extension, 'media'), { recursive: true });
  fs.mkdirSync(dist, { recursive: true });
  fs.mkdirSync(bin);
  fs.copyFileSync(SCRIPT, path.join(extension, 'scripts', 'refresh-stable-copy.mjs'));
  fs.writeFileSync(path.join(extension, 'package.json'), '{"name":"@palimtex/extension"}\n');
  fs.writeFileSync(path.join(extension, 'media', 'palimtex-icon.svg'), '<svg/>\n');
  fs.writeFileSync(
    path.join(dist, 'bundle-manifest.json'),
    JSON.stringify({ files: ['extension.cjs', 'webview-doc.js'] }),
  );
  fs.writeFileSync(path.join(dist, 'extension.cjs'), '// host bundle\n');
  fs.writeFileSync(path.join(dist, 'webview-doc.js'), '// webview bundle\n');
  // tsc output sits in dist too; VS Code loads only the bundles.
  fs.writeFileSync(path.join(dist, 'host-module.js'), '// not shipped\n');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** PATH holds only the stand-ins, so they use shell built-ins (echo, printf) and nothing else. */
function fakeGit(commit: string, changedFile = ''): void {
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh\ncase "$*" in\n  *rev-parse*) echo ${commit} ;;\n  *status*) printf '%s' '${changedFile}' ;;\n  *) exit 1 ;;\nesac\n`,
    { mode: 0o755 },
  );
}

/** A stand-in for VS Code's command line at `dir/name`: records its arguments, exits with `exitCode`. */
function fakeCode(dir: string, name = 'code', exitCode = 0): string {
  const argsFile = path.join(tmp, `${name}-args.txt`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, name),
    `#!/bin/sh\nfor a in "$@"; do echo "$a"; done > "${argsFile}"\nexit ${exitCode}\n`,
    { mode: 0o755 },
  );
  return argsFile;
}

function recordedArgs(argsFile: string): string[] {
  return fs.readFileSync(argsFile, 'utf8').split('\n').filter(Boolean);
}

// HOME points into the temp folder too. The script still finds /Applications/Visual Studio Code.app
// on a computer that has it, so a test that passes a project folder (which launches the editor) or
// checks the printed command also provides a stand-in: on PATH, under HOME, or in PALIMTEX_CODE.
function refresh(args: string[] = [], env: Record<string, string> = {}) {
  const result = spawnSync(
    process.execPath,
    [path.join(repo, 'packages', 'extension', 'scripts', 'refresh-stable-copy.mjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, PATH: bin, HOME: path.join(tmp, 'home'), ...env } },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function listFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

describe('refresh-stable-copy (npm run refresh:extension)', () => {
  it('copies the built extension into .worktrees/stable-extension-<commit> and prints how to open a project with it', () => {
    fakeGit('abc1234');
    fakeCode(bin);
    const run = refresh();
    expect(run.status, run.stderr).toBe(0);
    const copy = path.join(repo, '.worktrees', 'stable-extension-abc1234');
    expect(listFiles(copy)).toEqual(
      [
        'BUILT_FROM.txt',
        'dist/bundle-manifest.json',
        'dist/extension.cjs',
        'dist/webview-doc.js',
        'media/palimtex-icon.svg',
        'package.json',
      ].map((p) => p.split('/').join(path.sep)),
    );
    expect(fs.readFileSync(path.join(copy, 'BUILT_FROM.txt'), 'utf8').trim()).toBe('abc1234');
    expect(fs.readFileSync(path.join(copy, 'dist', 'extension.cjs'), 'utf8')).toBe(
      '// host bundle\n',
    );
    expect(run.stdout).toContain(`code --extensionDevelopmentPath="${copy}"`);
  });

  it('names a copy built with uncommitted changes <commit>-modified', () => {
    fakeGit('abc1234', ' M packages/extension/src/extension.ts');
    const run = refresh();
    expect(run.status, run.stderr).toBe(0);
    const copy = path.join(repo, '.worktrees', 'stable-extension-abc1234-modified');
    expect(fs.readFileSync(path.join(copy, 'BUILT_FROM.txt'), 'utf8').trim()).toBe(
      'abc1234-modified',
    );
  });

  it('names the copy by date and time when git is not available', () => {
    const run = refresh();
    expect(run.status, run.stderr).toBe(0);
    const copies = fs.readdirSync(path.join(repo, '.worktrees'));
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^stable-extension-local-\d{8}-\d{6}$/);
  });

  describe('with a project folder', () => {
    let project: string;
    let copy: string;
    beforeEach(() => {
      fakeGit('abc1234');
      project = path.join(tmp, 'My Paper');
      fs.mkdirSync(project);
      copy = path.join(repo, '.worktrees', 'stable-extension-abc1234');
    });

    it('opens it in VS Code with the new copy through `code` on PATH', () => {
      const argsFile = fakeCode(bin);
      const run = refresh([project]);
      expect(run.status, run.stderr).toBe(0);
      expect(recordedArgs(argsFile)).toEqual([`--extensionDevelopmentPath=${copy}`, project]);
      expect(run.stdout).toContain(`code --extensionDevelopmentPath="${copy}" "${project}"`);
      expect(run.stdout).toMatch(/opened/i);
    });

    // The owner's Mac: VS Code installed, its `code` command never added to PATH.
    it('uses the command line inside the VS Code app when `code` is not on PATH', () => {
      const appCli = path.join(
        tmp,
        'home',
        'Applications',
        'Visual Studio Code.app',
        'Contents',
        'Resources',
        'app',
        'bin',
      );
      const argsFile = fakeCode(appCli);
      const run = refresh([project]);
      expect(run.status, run.stderr).toBe(0);
      expect(recordedArgs(argsFile)).toEqual([`--extensionDevelopmentPath=${copy}`, project]);
      // The printed command runs as it is, without `code` on PATH.
      expect(run.stdout).toContain(
        `"${path.join(appCli, 'code')}" --extensionDevelopmentPath="${copy}" "${project}"`,
      );
    });

    it('uses the command line PALIMTEX_CODE names (another editor) instead of `code`', () => {
      const pathArgs = fakeCode(bin);
      const editorArgs = fakeCode(path.join(tmp, 'editor'), 'cursor');
      const run = refresh([project], { PALIMTEX_CODE: path.join(tmp, 'editor', 'cursor') });
      expect(run.status, run.stderr).toBe(0);
      expect(recordedArgs(editorArgs)).toEqual([`--extensionDevelopmentPath=${copy}`, project]);
      expect(fs.existsSync(pathArgs)).toBe(false);
    });

    it('says what is missing and how to install it when no command line is found', () => {
      const missing = path.join(tmp, 'nowhere', 'code');
      const run = refresh([project], { PALIMTEX_CODE: missing });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain(missing);
      expect(run.stdout).toContain("Shell Command: Install 'code' command in PATH");
      expect(run.stdout).toContain(`--extensionDevelopmentPath="${copy}" "${project}"`);
      expect(run.stdout).not.toMatch(/opened/i);
    });

    it('says so when the command line starts but fails', () => {
      fakeCode(bin, 'code', 3);
      const run = refresh([project]);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toMatch(/exited with status 3/);
      expect(run.stdout).not.toMatch(/opened/i);
    });
  });

  it('refreshes the same commit again in place and names the other copies to delete', () => {
    fakeGit('abc1234');
    fs.mkdirSync(path.join(repo, '.worktrees', 'stable-extension-0ld0001', 'dist'), {
      recursive: true,
    });
    expect(refresh().status).toBe(0);
    fs.writeFileSync(path.join(dist, 'extension.cjs'), '// host bundle, rebuilt\n');
    const run = refresh();
    expect(run.status, run.stderr).toBe(0);
    const copy = path.join(repo, '.worktrees', 'stable-extension-abc1234');
    expect(fs.readFileSync(path.join(copy, 'dist', 'extension.cjs'), 'utf8')).toBe(
      '// host bundle, rebuilt\n',
    );
    expect(run.stdout).toContain('stable-extension-0ld0001');
    expect(run.stdout).not.toMatch(/delete[^\n]*stable-extension-abc1234/i);
  });

  it('refuses without a complete build and creates nothing', () => {
    fakeGit('abc1234');
    fs.rmSync(path.join(dist, 'webview-doc.js'));
    let run = refresh();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('webview-doc.js');
    expect(run.stderr).toContain('npm run build');

    fs.rmSync(path.join(dist, 'bundle-manifest.json'));
    run = refresh();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('npm run build');
    expect(fs.existsSync(path.join(repo, '.worktrees'))).toBe(false);
  });
});

describe('the README a VSIX ships', () => {
  it('has no SVG picture: the packager refuses to build a VSIX with one', () => {
    const readme = fs.readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
    const pictures = [...readme.matchAll(/<img[^>]*\bsrc="([^"]+)"|!\[[^\]]*\]\(([^)\s]+)/g)].map(
      (match) => (match[1] ?? match[2])!,
    );
    expect(pictures.length).toBeGreaterThan(0);
    expect(pictures.filter((src) => /\.svg\b/i.test(src))).toEqual([]);
  });
});
