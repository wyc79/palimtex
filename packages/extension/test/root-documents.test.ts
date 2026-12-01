import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initProject,
  listProjectRoots,
  readCurrentState,
  scanRootCandidates,
  setProjectRoots,
  updateProjectRoot,
} from '@palimtex/core';

const ui = vi.hoisted(() => ({
  answers: [] as Array<string | string[] | undefined>,
  picks: [] as Array<{ labels: string[]; picked: string[]; title?: string }>,
  infos: [] as string[],
}));

vi.mock('vscode', () => ({
  window: {
    showQuickPick: async (
      items: Array<{ label: string; picked?: boolean }>,
      opts?: { title?: string },
    ) => {
      ui.picks.push({
        labels: items.map((item) => item.label),
        picked: items.filter((item) => item.picked).map((item) => item.label),
        title: opts?.title,
      });
      const answer = ui.answers.shift();
      if (answer === undefined) return undefined;
      return Array.isArray(answer)
        ? items.filter((item) => answer.includes(item.label))
        : items.find((item) => item.label === answer);
    },
    showInformationMessage: async (text: string) => {
      ui.infos.push(text);
      return undefined;
    },
  },
}));

import {
  chooseRootDocuments,
  connectBibliography,
  pickProjectRoots,
  setDocumentPdfHistory,
} from '../src/root-documents.js';

const tempDirs: string[] = [];
beforeEach(() => {
  ui.answers.length = 0;
  ui.picks.length = 0;
  ui.infos.length = 0;
});
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-root-docs-'));
  tempDirs.push(root);
  const doc =
    '\\documentclass{article}\n\\begin{document}\nX.\n\\bibliography{refs}\n\\end{document}\n';
  fs.mkdirSync(path.join(root, 'tex', 'backup'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tex', 'main.tex'), doc);
  fs.writeFileSync(path.join(root, 'tex', 'supp.tex'), doc);
  fs.writeFileSync(path.join(root, 'tex', 'backup', 'old.tex'), doc);
  fs.writeFileSync(path.join(root, 'tex', 'refs.bib'), '@misc{a, title={A}}\n');
  fs.writeFileSync(path.join(root, 'tex', 'other.bib'), '@misc{b, title={B}}\n');
  return root;
}

describe('choosing main and supplementary documents (#9)', () => {
  it('asks which documents to track, then which are supplements, with suggestions preselected', async () => {
    const root = makeProject();
    ui.answers.push(['tex/main.tex', 'tex/supp.tex'], ['tex/supp.tex']);
    const roots = await pickProjectRoots(root, scanRootCandidates(root));
    expect(roots).toEqual([
      { path: 'tex/main.tex', role: 'main' },
      { path: 'tex/supp.tex', role: 'supplement' },
    ]);
    expect(ui.picks[0]).toMatchObject({
      labels: ['tex/backup/old.tex', 'tex/main.tex', 'tex/supp.tex'],
      picked: ['tex/main.tex', 'tex/supp.tex'],
    });
    expect(ui.picks[1]).toMatchObject({
      labels: ['tex/main.tex', 'tex/supp.tex'],
      picked: ['tex/supp.tex'],
    });
    // Nothing suggests a one-off copy, so there is no third question.
    expect(ui.picks).toHaveLength(2);
  });

  it('changes the documents of an existing project and keeps their settings', async () => {
    const root = makeProject();
    initProject(root, { rootTex: 'tex/main.tex' });
    setProjectRoots(root, [
      { path: 'tex/main.tex', role: 'main' },
      { path: 'tex/supp.tex', role: 'supplement', history: 'latest-only' },
    ]);
    ui.answers.push(['tex/main.tex', 'tex/supp.tex'], ['tex/supp.tex'], ['tex/supp.tex']);
    await chooseRootDocuments(root);
    expect(ui.picks[1]!.picked).toEqual(['tex/supp.tex']);
    expect(ui.picks[2]!.picked).toEqual(['tex/supp.tex']);
    expect(listProjectRoots(root)[1]).toEqual({
      path: 'tex/supp.tex',
      role: 'supplement',
      history: 'latest-only',
    });

    ui.answers.push(undefined);
    await chooseRootDocuments(root);
    expect(listProjectRoots(root)).toHaveLength(2);
  });

  it('sets up two canonical resumes and a tailored copy that keeps only its latest PDF', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-resume-picker-'));
    tempDirs.push(root);
    fs.cpSync(fileURLToPath(new URL('../../../tests/fixtures/resume-set', import.meta.url)), root, {
      recursive: true,
    });
    const docs = [
      'fictional_project_management_canonical.tex',
      'fictional_resume_tailored.tex',
      'fictional_resume.tex',
    ];
    ui.answers.push(docs, [], ['fictional_resume_tailored.tex']);
    const roots = await pickProjectRoots(root, scanRootCandidates(root));
    expect(ui.picks[0]!.picked).toEqual(docs);
    expect(ui.picks[2]!.picked).toEqual(['fictional_resume_tailored.tex']);
    expect(roots).toEqual([
      { path: 'fictional_project_management_canonical.tex', role: 'main' },
      { path: 'fictional_resume_tailored.tex', role: 'main', history: 'latest-only' },
      { path: 'fictional_resume.tex', role: 'main' },
    ]);
  });

  it('keeps one main document even if every chosen document is marked a supplement', async () => {
    const root = makeProject();
    ui.answers.push(['tex/main.tex', 'tex/supp.tex'], ['tex/main.tex', 'tex/supp.tex']);
    const roots = await pickProjectRoots(root, scanRootCandidates(root));
    expect(roots?.map((r) => r.role)).toEqual(['main', 'supplement']);
  });
});

describe('per-document commands (#8, #7)', () => {
  function setUp(): string {
    const root = makeProject();
    initProject(root, { rootTex: 'tex/main.tex' });
    setProjectRoots(root, [
      { path: 'tex/main.tex', role: 'main' },
      { path: 'tex/supp.tex', role: 'supplement' },
    ]);
    return root;
  }

  it('sets the open document to keep only its latest PDF', async () => {
    const root = setUp();
    ui.answers.push('Latest only');
    await setDocumentPdfHistory(root, path.join(root, 'tex', 'supp.tex'));
    expect(listProjectRoots(root)[1]!.history).toBe('latest-only');
    expect(ui.picks.map((p) => p.title)).toEqual(['PalimTeX: PDF history for tex/supp.tex']);

    ui.answers.push('tex/main.tex', 'Latest only');
    await setDocumentPdfHistory(root);
    expect(listProjectRoots(root)[0]!.history).toBe('latest-only');
    updateProjectRoot(root, 'tex/main.tex', { history: 'archive' });
  });

  it('connects chosen .bib files to the open document through a suggestion', async () => {
    const root = setUp();
    ui.answers.push(['tex/other.bib']);
    expect(
      await connectBibliography(
        root,
        { kind: 'human', name: 'me' },
        path.join(root, 'tex', 'main.tex'),
      ),
    ).toBe(true);
    expect(ui.picks[0]!.labels).toEqual(['tex/other.bib']);
    const [revision] = [...readCurrentState(root).revisions.values()];
    expect(revision!.sourceOps[0]!.replacement).toBe('\\bibliography{refs,other}');
    expect(listProjectRoots(root)[0]!.bib).toEqual(['tex/other.bib']);
    expect(ui.infos[0]).toMatch(/connected 1 \.bib file/);
  });
});
