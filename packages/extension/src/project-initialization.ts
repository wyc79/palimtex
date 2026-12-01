import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type HistoryMode,
  type InitProjectResult,
  type ProjectRootConfig,
  type RootCandidate,
  initProject,
  scanRootCandidates,
  setProjectRoots,
} from '@palimtex/core';

/** Ask which documents are the main text and separate supplements (undefined = cancel). */
export type ChooseProjectRoots = (
  projectRoot: string,
  candidates: RootCandidate[],
) => Promise<ProjectRootConfig[] | undefined>;

/** One document that is plainly the main text needs no question. */
export function obviousProjectRoots(
  candidates: readonly RootCandidate[],
): ProjectRootConfig[] | undefined {
  const usable = candidates.filter((candidate) => candidate.suggestedRole !== 'ignore');
  if (usable.length === 1 && usable[0]!.suggestedRole === 'main') {
    return [{ path: usable[0]!.path, role: 'main' }];
  }
  return undefined;
}

export type ProjectInitializationChoice = 'initialize' | 'not-now' | undefined;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[char]!;
  });
}

export function buildProjectSetupRequiredHtml(projectRoot: string): string {
  const projectName = escapeHtml(path.basename(path.resolve(projectRoot)) || projectRoot);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PalimTeX Setup Required</title>
</head>
<body>
  <main>
    <h1>PalimTeX is not initialized</h1>
    <p>No files were created in <strong>${projectName}</strong>.</p>
    <p>Run <strong>PalimTeX: Initialize Current Project</strong> from the Command Palette, then reopen this view.</p>
  </main>
</body>
</html>`;
}

export function hasPalimtexConfig(projectRoot: string): boolean {
  return fs.existsSync(path.join(path.resolve(projectRoot), 'palimtex', 'config.json'));
}

export function initializeExtensionProject(
  projectRoot: string,
  historyMode: HistoryMode,
  roots?: readonly ProjectRootConfig[],
): InitProjectResult {
  const root = path.resolve(projectRoot);
  const storePath = path.join(root, 'palimtex');
  const storeExisted = fs.existsSync(storePath);
  const main = roots?.find((entry) => entry.role === 'main');

  try {
    // Without a choice, discovery finds the root or fails: never guess a missing main.tex.
    const result = initProject(root, { ...(main ? { rootTex: main.path } : {}), historyMode });
    if (roots && roots.length > 1) {
      return { ...result, config: setProjectRoots(root, roots) };
    }
    return result;
  } catch (error) {
    if (!storeExisted) {
      fs.rmSync(storePath, { recursive: true, force: true });
    }
    throw error;
  }
}

export class ProjectInitializationGate {
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(
    private readonly resolveHistoryMode: () => HistoryMode,
    private readonly chooseRoots?: ChooseProjectRoots,
  ) {}

  ensure(
    projectRoot: string,
    requestConsent: () => Promise<ProjectInitializationChoice>,
  ): Promise<boolean> {
    const root = path.resolve(projectRoot);
    if (hasPalimtexConfig(root)) return Promise.resolve(true);

    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const active = this.inFlight.get(key);
    if (active) return active;

    const pending = this.ensureOnce(root, requestConsent).finally(() => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending);
    return pending;
  }

  private async ensureOnce(
    projectRoot: string,
    requestConsent: () => Promise<ProjectInitializationChoice>,
  ): Promise<boolean> {
    const choice = await requestConsent();
    if (choice !== 'initialize') return false;
    if (!hasPalimtexConfig(projectRoot)) {
      const candidates = scanRootCandidates(projectRoot);
      let roots = obviousProjectRoots(candidates);
      if (!roots && candidates.length > 0 && this.chooseRoots) {
        roots = await this.chooseRoots(projectRoot, candidates);
        if (!roots) return false;
      }
      initializeExtensionProject(projectRoot, this.resolveHistoryMode(), roots);
    }
    return true;
  }
}
