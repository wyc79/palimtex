/**
 * Project setup and settings: the Settings command opens the Settings page for the active file's
 * project; Initialize Current Project sets up a single-document project without asking, in the
 * one project shape (KF D44); a project in an older folder shape whose tidy answer is auto is
 * tidied on its first use. The second scenario sets up fresh-paper, so it runs after every
 * scenario that needs it untouched.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  captureSourceSnapshot,
  planProjectLayout,
  publishPdfBuild,
  readCurrentState,
  readProjectConfig,
  transact,
  writeLatestRenderedCopy,
} from '@palimtex/core';
import {
  check,
  editText,
  openTextEditor,
  projects,
  scenario,
  setUpProject,
  waitFor,
  waitForWebviewText,
  webviewPanelTab,
} from '../scenario-kit.mjs';

scenario(
  "setup: PalimTeX: Settings opens the Settings page for the active file's project",
  async () => {
    const root = setUpProject('two-doc-paper');
    await openTextEditor(path.join(root, 'src', 'supplement.tex'));
    await vscode.commands.executeCommand('palimtex.openSettings');
    // VS Code reports a new panel's tab as opened, then as active in a separate event.
    await waitFor(
      'the Settings page to be the active tab',
      () => webviewPanelTab('palimtex.settings', 'two-doc-paper')?.isActive,
    );
    // Both documents of this project are listed with their roles.
    await waitForWebviewText('PalimTeX Settings', 'src/supplement.tex');
    await waitForWebviewText('PalimTeX Settings', 'src/article.tex');
  },
);

scenario('setup: Initialize Current Project sets up a single-document project', async () => {
  const fresh = projects['fresh-paper'];
  check(!fs.existsSync(path.join(fresh, 'palimtex')), 'fresh-paper was already set up');
  await openTextEditor(path.join(fresh, 'main.tex'));
  await vscode.commands.executeCommand('palimtex.initializeProject');
  const config = readProjectConfig(fresh);
  check(config?.rootTex === 'main.tex', `root document: ${config?.rootTex}`);
  check(config.renderDir === 'rendered_pdfs', `render folder: ${config.renderDir}`);
  check(planProjectLayout(fresh).matches, 'a new project is not in the one shape');
});

scenario(
  'setup: a project in an older folder shape whose tidy answer is auto is tidied on its first use (KF D44)',
  async () => {
    const root = setUpProject('older-paper');
    const actor = { kind: 'system', name: 'older-version' };
    const configPath = path.join(root, 'palimtex', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    fs.writeFileSync(
      configPath,
      JSON.stringify({ ...config, renderDir: 'palimtex/rendered', layout: { tidy: 'auto' } }),
    );
    // A build as older versions kept it: its PDF in palimtex/rendered/archive/<day>/, its copy
    // on top of palimtex/rendered/.
    const snapshot = captureSourceSnapshot(root, { rootTex: 'main.tex' });
    const pdfPath = path.join(os.tmpdir(), `palimtex-older-paper-${process.pid}.pdf`);
    fs.writeFileSync(pdfPath, '%PDF-1.4\n% an older build\ntrailer\n<<>>\n%%EOF\n');
    const build = publishPdfBuild(root, actor, {
      rootTex: 'main.tex',
      buildType: 'canonical',
      compiledAt: '2026-11-29T09:00:00.000Z',
      publishedAt: '2026-11-29T09:00:00.000Z',
      sourceSnapshotId: snapshot.manifest.snapshotId,
      sourceStateHash: snapshot.inventory.sourceStateHash,
      compileRootRelPath: '.',
      sourceInventoryRootTex: snapshot.inventory.rootTex,
      sourceInputs: snapshot.inventory.inputs,
      pdfPath,
    });
    fs.rmSync(pdfPath, { force: true });
    const recorded = path.join(root, ...build.artifacts.pdfRelPath.split('/'));
    writeLatestRenderedCopy(root, 'main.tex', 'canonical', recorded);
    const older = 'palimtex/rendered/archive/2026-11-29/main_090000.pdf';
    fs.mkdirSync(path.dirname(path.join(root, older)), { recursive: true });
    fs.renameSync(recorded, path.join(root, older));
    transact(root, actor, () => [
      {
        type: 'pdf.artifacts_relocated',
        payload: {
          moveId: `older-${build.buildId}`,
          toRenderDir: 'palimtex/rendered',
          builds: [{ buildId: build.buildId, pdfRelPath: older }],
        },
      },
    ]);
    check(!planProjectLayout(root).matches, 'the older shape was not made');

    // The project's first use this session: a save in it.
    const editor = await openTextEditor(path.join(root, 'main.tex'));
    await editText(editor.document, '\\end{document}', '\n\\end{document}');
    await editor.document.save();
    await waitFor(
      'the project tidied into the one shape',
      () =>
        planProjectLayout(root).matches && !fs.existsSync(path.join(root, 'palimtex', 'rendered')),
      { timeout: 20000 },
    );
    check(
      readProjectConfig(root).renderDir === 'rendered_pdfs',
      `render folder: ${readProjectConfig(root).renderDir}`,
    );
    check(
      fs.readdirSync(path.join(root, 'rendered_pdfs')).join(',') === 'main.pdf',
      `rendered_pdfs holds ${fs.readdirSync(path.join(root, 'rendered_pdfs')).join(', ')}`,
    );
    const moved = readCurrentState(root).pdfBuilds.get(build.buildId).artifacts.pdfRelPath;
    check(
      moved === `palimtex/build/archive/2026-11-29/${build.buildId}/manuscript.pdf`,
      `the build's PDF is at ${moved}`,
    );
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  },
);
